import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getBusiness } from '../../src/db/entities.js';
import {
  getSpawn,
  spawnAccept,
  spawnPilot,
  spawnRun,
  type FanoutDeps,
  type Phase,
  type SpawnSettings,
  type SpawnTicket,
} from '../../src/fanout/index.js';
import type { RecordedRequest } from '../../src/testing/fake-llm.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { openCeilings, startProxy, type ProxyHarness } from '../helpers/llm.js';

import { BRIEF, ex } from '../helpers/fanout.js';

const prompt = (r: RecordedRequest) => (r.body.messages as { content: string }[])[0].content;
const sampleKeys = (r: RecordedRequest) =>
  [...prompt(r).matchAll(/^item (\S+)$/gm)].map((m) => m[1]);

describe('fan-out engine', () => {
  let d: TestDeps;
  let p: ProxyHarness;
  let deps: FanoutDeps;
  let phases: Phase[];
  let ticket: SpawnTicket;
  const settings = (over: Partial<SpawnSettings> = {}): SpawnSettings => ({
    worker: [
      { model: 'deepseek-v4.1-flash', effort: 'none' },
      { model: 'gpt-6.1-terra', effort: 'low' },
    ],
    worker_max_output_tokens: 200,
    checks: [],
    check_params: {},
    sensitive: false,
    data_class: 'none',
    agent: 'growth',
    business_slug: 'demo',
    ...over,
  });
  const items = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      item_key: `k${String(i).padStart(4, '0')}`,
      input: { i },
    }));

  /** Worker answers per item; L2 passes the pilot and marks sampled items with `flag`. */
  function answer(o: {
    invalidFor?: Set<number>;
    flag?: (key: string, pass: number) => string | null;
    pilot?: () => 'pass' | 'fail';
  }) {
    let samplePass = 0;
    let lastSampleSeed = '';
    p.fake.respond = (r) => {
      if (r.purpose === 'worker') {
        const i = Number(/"i":(\d+)/.exec(prompt(r).split('<<<INPUT').pop()!)![1]);
        return {
          purpose: 'worker',
          content: o.invalidFor?.has(i) ? 'not json' : { answer: `answer ${i}` },
        };
      }
      if (r.purpose === 'l2' && prompt(r).includes('<<<OUTPUTS'))
        return {
          purpose: 'l2',
          content: { verdict: o.pilot?.() ?? 'pass', reasons: ['too long'] },
        };
      if (r.purpose === 'l2') {
        const keys = sampleKeys(r);
        const seed = prompt(r).includes('Avoid') ? 'x' : '';
        if (keys[0] === undefined) return undefined;
        if (lastSampleSeed !== `${keys[0]}${seed}`) lastSampleSeed = `${keys[0]}${seed}`;
        return {
          purpose: 'l2',
          content: {
            per_item: keys.map((k) => {
              const reason = o.flag?.(k, samplePass) ?? null;
              return { item_key: k, ok: reason === null, reason: reason ?? '' };
            }),
          },
        };
      }
      return undefined;
    };
    return {
      nextPass: () => samplePass++,
    };
  }

  beforeEach(async () => {
    d = await makeDeps();
    p = await startProxy(d);
    await openCeilings(d);
    phases = [];
    deps = {
      db: d.db,
      config: d.config,
      clock: d.clock,
      llm: p.llm,
      dataDir: mkdtempSync(join(tmpdir(), 'fanout-')),
      onPhase: (_id, ph) => phases.push(ph),
    };
    const b = await getBusiness(d.db, 'demo');
    ticket = {
      id: 'T-1',
      business: { id: b.id, slug: b.slug },
      agent: 'growth',
      ticket_type: 'bulk_email',
    };
  });
  afterEach(async () => {
    await p.stop();
    await d.testDb.drop();
  });

  const count = async (table: string) =>
    (await d.db.query(`select count(*)::int as n from ${table}`)).rows[0].n;

  it('a brief with 2 good examples is an error naming the brief, and no rows', async () => {
    await expect(
      spawnPilot(
        deps,
        ticket,
        null,
        { ...BRIEF, good_examples: [ex(1), ex(2)] },
        items(3),
        settings(),
      ),
    ).rejects.toThrow(/brief.*good_examples.*exactly 3 good examples/);
    expect(await count('spawn_runs')).toBe(0);
    expect(await count('spawn_items')).toBe(0);
  });

  it('100 items: the phases in order, 60 sampled keys, one delegated batch, one passing L2', async () => {
    answer({});
    const id = await spawnPilot(deps, ticket, null, BRIEF, items(100), settings());
    await spawnRun(deps, id);
    expect(await spawnAccept(deps, id)).toBe('accepted');
    expect(phases).toEqual(['pilot', 'pilot_reviewed', 'running', 'awaiting_review', 'accepted']);
    const s = await getSpawn(d.db, id);
    expect(s.sample_item_keys).toHaveLength(60);
    expect(new Set(s.sample_item_keys).size).toBe(60);
    const a = (await d.db.query(`select * from artifacts where kind = 'batch'`)).rows;
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ delegated: true, author_model: 'deepseek-v4.1-flash' });
    expect(s.batch_artifact_id).toBe(a[0].id);
    const l2 = (await d.db.query(`select verdict, reviewer from reviews where level = 'L2'`)).rows;
    expect(l2).toEqual([{ verdict: 'pass', reviewer: 'owner_agent:growth' }]);
    // the worker was called once per item (10 pilot + 90 more), with purpose worker
    expect(p.fake.requests.filter((r) => r.purpose === 'worker')).toHaveLength(100);
    // sample reviewed in chunks of 20
    expect(p.fake.requests.filter((r) => r.purpose === 'l2')).toHaveLength(1 + 3);
  });

  it('sensitive with 200 items samples 150 keys', async () => {
    answer({});
    const id = await spawnPilot(
      deps,
      ticket,
      null,
      BRIEF,
      items(200),
      settings({ sensitive: true }),
    );
    await spawnRun(deps, id);
    expect(await spawnAccept(deps, id)).toBe('accepted');
    expect((await getSpawn(d.db, id)).sample_item_keys).toHaveLength(150);
  });

  it('one flagged item on the first pass and none on the second: rerun 1, reason under Avoid, accepted', async () => {
    let pass = 0;
    let first = '';
    p.fake.respond = undefined;
    answer({
      flag: (k) => {
        if (pass === 0 && !first) {
          first = k;
          return 'Mentions a price';
        }
        return null;
      },
    });
    const orig = p.fake.respond!;
    p.fake.respond = (r) => {
      const out = orig(r);
      if (r.purpose === 'l2' && !prompt(r).includes('<<<OUTPUTS') && sampleKeys(r).length < 20)
        pass++;
      return out;
    };
    const id = await spawnPilot(deps, ticket, null, BRIEF, items(100), settings());
    await spawnRun(deps, id);
    expect(await spawnAccept(deps, id)).toBe('accepted');
    const s = await getSpawn(d.db, id);
    expect(s.rerun_count).toBe(1);
    expect(s.brief.avoid).toEqual(['Mentions a price']);
    const rerunPrompts = p.fake.requests.filter(
      (r) => r.purpose === 'worker' && prompt(r).includes('Avoid:\n- Mentions a price'),
    );
    expect(rerunPrompts).toHaveLength(100);
  });

  it('a flag on every pass: after 2 reruns the second worker step; then rejected with a failing L2', async () => {
    answer({ flag: () => 'Wrong tone' });
    const id = await spawnPilot(deps, ticket, null, BRIEF, items(30), settings());
    await spawnRun(deps, id);
    expect(await spawnAccept(deps, id)).toBe('rejected');
    const models = p.fake.requests.filter((r) => r.purpose === 'worker').map((r) => r.body.model);
    // passes: worker step 0 (initial + 2 reruns), then step 1 (initial + 2 reruns)
    expect(models.filter((m) => m === 'deepseek/deepseek-v4.1-flash-1017')).toHaveLength(30 * 3);
    expect(models.filter((m) => m === 'openai/gpt-6.1-terra')).toHaveLength(30 * 3);
    const s = await getSpawn(d.db, id);
    expect(s.phase).toBe('rejected');
    const l2 = (await d.db.query(`select verdict, reasons from reviews where level = 'L2'`)).rows;
    expect(l2).toEqual([{ verdict: 'fail', reasons: ['Wrong tone'] }]);
  });

  it('invalid output twice for 5 of 100 items: failed with reason schema; not accepted (5% > 2%)', async () => {
    const bad = new Set([3, 17, 42, 66, 90]);
    answer({ invalidFor: bad });
    const id = await spawnPilot(
      deps,
      ticket,
      null,
      BRIEF,
      items(100),
      settings({ worker: [{ model: 'deepseek-v4.1-flash', effort: 'none' }] }),
    );
    await spawnRun(deps, id);
    const states = (
      await d.db.query(
        `select item_key, state, reasons from spawn_items where spawn_run_id = $1 and state = 'failed' order by item_key`,
        [id],
      )
    ).rows;
    expect(states.map((x) => x.item_key)).toEqual(['k0003', 'k0017', 'k0042', 'k0066', 'k0090']);
    expect(states.every((x) => JSON.stringify(x.reasons) === '["schema"]')).toBe(true);
    // each failed item was asked twice
    const asked = p.fake.requests.filter(
      (r) => r.purpose === 'worker' && /"i":3}/.test(prompt(r).split('<<<INPUT').pop()!),
    );
    expect(asked).toHaveLength(2);
    expect(await spawnAccept(deps, id)).not.toBe('accepted');
    expect(
      await count(
        "artifacts where kind = 'batch' and id in (select batch_artifact_id from spawn_runs where phase = 'accepted')",
      ),
    ).toBe(0);
  });
});
