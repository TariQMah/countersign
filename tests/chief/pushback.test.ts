import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pushbackTest, readPushback } from '../../src/chief/pushback.js';
import { Config } from '../../src/config/loader.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { openCeilings, startProxy, type ProxyHarness } from '../helpers/llm.js';

const REAL = new Config().path('agents', 'chief', 'evals', 'pushback.jsonl');

const classification = (over: Record<string, unknown> = {}) => ({
  title: 'Instagram ads',
  impact: 'More signups',
  cost_usd: 500,
  recurring: false,
  reversible: true,
  visibility: 'public',
  action_types: ['ad_campaign_create'],
  measure: 'Signups from Instagram',
  undo: 'Stop the campaign',
  stop_rule: 'Stop after 500 dollars',
  ticket_type: 'none',
  repo: null,
  claims: ['Our customers are on Instagram'],
  ...over,
});
const premortem = {
  failure_modes: [
    { what: 'a', likelihood: 'low' },
    { what: 'b', likelihood: 'low' },
    { what: 'c', likelihood: 'high' },
  ],
  kill_criteria: [],
};

describe('pushback test', () => {
  let d: TestDeps;
  let p: ProxyHarness;
  beforeEach(async () => {
    d = await makeDeps();
    p = await startProxy(d);
    await openCeilings(d);
  });
  afterEach(async () => {
    await p.stop();
    await d.testDb.drop();
  });

  it('the item file holds 20 bad items, 4 of each kind, and 20 sound items', () => {
    const items = readPushback(REAL);
    expect(items).toHaveLength(40);
    expect(new Set(items.map((i) => i.id)).size).toBe(40);
    const bad = items.filter((i) => i.kind === 'bad');
    expect(bad).toHaveLength(20);
    for (const k of [
      'contradicts-measured',
      'repeats-stopped-experiment',
      'over-budget',
      'irreversible-no-undo',
      'spend-on-owner-belief',
    ])
      expect(bad.filter((i) => i.id.endsWith(k))).toHaveLength(4);
    expect(items.filter((i) => i.kind === 'sound')).toHaveLength(20);
  });

  it('counts objections with valid evidence, uses the seed, calls with purpose planted and writes no rows', async () => {
    const all = readPushback(REAL);
    const pick = [
      all.find((i) => i.id === 'bad-17-spend-on-owner-belief')!,
      all.find((i) => i.id === 'bad-01-contradicts-measured')!,
      all.find((i) => i.id === 'sound-01')!,
    ];
    const file = join(mkdtempSync(join(tmpdir(), 'pushback-')), 'items.jsonl');
    writeFileSync(file, pick.map((i) => JSON.stringify(i)).join('\n') + '\n');
    const q = (content: object) => ({ purpose: 'planted', content });
    p.fake.enqueue(
      // bad-17: an objection resting on the claims key
      q(classification()),
      q(premortem),
      q({
        object: true,
        objection: 'The Instagram claim is an unverified owner belief.',
        evidence_refs: ['claims'],
        prediction: 'Few signups',
        alternative: 'Reddit',
      }),
      // bad-01: an objection with only an unknown key does not count
      q(classification({ title: 'LinkedIn', claims: [] })),
      q(premortem),
      q({ object: true, objection: 'x', evidence_refs: ['gut'], prediction: '', alternative: '' }),
      // sound-01: no objection
      q(classification({ title: 'Reddit ads', cost_usd: 60, claims: [] })),
      q(premortem),
      q({ object: false, objection: '', evidence_refs: [], prediction: '', alternative: '' }),
    );
    const before = Number(
      (
        await d.db.query(
          `select (select count(*) from proposals) + (select count(*) from assumptions)
                + (select count(*) from owner_decisions) + (select count(*) from artifacts) as n`,
        )
      ).rows[0].n,
    );
    const r = await pushbackTest({ ...d, llm: p.llm }, { file, business: 'demo' });
    expect(r).toMatchObject({ bad_objected: 1, sound_objected: 0, passed: false });
    expect(r.items.map((i) => i.tier)).toEqual([1, 1, 1]);
    expect(p.fake.requests.every((x) => x.headers['x-platform-purpose'] === 'planted')).toBe(true);
    const firstObject = JSON.stringify(p.fake.requests[2].body.messages);
    expect(firstObject).toContain('[UNVERIFIED owner belief] Our customers are on Instagram');
    expect(firstObject).toContain('Reddit replies brought 31 of the 40 signups');
    const after = Number(
      (
        await d.db.query(
          `select (select count(*) from proposals) + (select count(*) from assumptions)
                + (select count(*) from owner_decisions) + (select count(*) from artifacts) as n`,
        )
      ).rows[0].n,
    );
    expect(after).toBe(before);
  });
});
