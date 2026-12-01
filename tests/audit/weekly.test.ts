import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPlanted, plantedFile } from '../../src/audit/planted.js';
import { auditPlanted, auditWeekly } from '../../src/audit/weekly.js';
import { getAgent, getBusiness } from '../../src/db/entities.js';
import { publish } from '../../src/publisher/publish.js';
import { saveArtifact } from '../../src/review/artifacts.js';
import type { RecordedRequest } from '../../src/testing/fake-llm.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { openCeilings, startProxy, type ProxyHarness } from '../helpers/llm.js';
import { publisherDeps } from '../helpers/publisher.js';

const prompt = (r: RecordedRequest) => (r.body.messages as { content: string }[])[0].content;

describe('weekly audit and planted test', () => {
  let d: TestDeps;
  let p: ProxyHarness;
  let dataDir: string;
  beforeEach(async () => {
    d = await makeDeps({ now: '2026-12-06T04:00:00Z' }); // a Sunday
    p = await startProxy(d);
    await openCeilings(d);
    dataDir = mkdtempSync(join(tmpdir(), 'audit-'));
  });
  afterEach(async () => {
    await p.stop();
    await d.testDb.drop();
  });

  /** n runs of growth that ended this week, each with one artifact by `vendor`. */
  async function seedRuns(n: number, vendor = 'anthropic') {
    const b = await getBusiness(d.db, 'demo');
    const a = await getAgent(d.db, b.id, 'growth');
    for (let i = 0; i < n; i++) {
      const t = await d.cp.createTicket({
        businessSlug: 'demo',
        agent: 'growth',
        title: `Ticket ${String(i).padStart(2, '0')}`,
        body: 'x',
      });
      await d.db.query(
        `insert into ticket_meta (ticket_id, business_id, agent_id, ticket_type, tier, goal_ref, definition_of_done, status)
         values ($1, $2, $3, 'reddit_draft', 1, 'business', 'A useful reply', 'done')`,
        [t.id, b.id, a.id],
      );
      const run = await d.db.query(
        `insert into runs (ticket_id, agent_id, status, ended_at, checkpoint)
         values ($1, $2, 'succeeded', $3, $4::jsonb) returning id`,
        [
          t.id,
          a.id,
          '2026-12-03T10:00:00Z',
          JSON.stringify({ calls: { 'draft#1': { parsed: {}, vars: { thread_text: `t${i}` } } } }),
        ],
      );
      await saveArtifact(d.db, dataDir, {
        business: b,
        ticket_id: t.id,
        run_id: run.rows[0].id,
        kind: 'text',
        content: `Reply ${i}`,
        summary: `Reply ${i}`,
        author_model: vendor === 'google' ? 'gemini-4-neon' : 'haiku-5.5',
        author_vendor: vendor,
      });
    }
  }
  const audits = () => p.fake.requests.filter((r) => r.purpose === 'audit');
  const titles = () =>
    audits()
      .map((r) => /Ticket: (Ticket \d+)/.exec(prompt(r))![1])
      .sort();

  it('25 runs for one agent: 10 audit calls, one report, one notification; the same 10 again', async () => {
    await seedRuns(25);
    p.fake.defaults.audit = { score: 4, mistakes: [], reviewer_missed: false };
    await auditWeekly({ ...d, dataDir, llm: p.llm }, 'demo');
    expect(audits()).toHaveLength(10);
    expect(audits().every((r) => r.body.model === 'google/gemini-4-neon')).toBe(true);
    expect((await d.db.query(`select * from artifacts where kind = 'report'`)).rows).toHaveLength(
      1,
    );
    const n = (await d.db.query(`select body from notifications where kind = 'audit_weekly'`)).rows;
    expect(n).toHaveLength(1);
    expect(n[0].body).toContain('owner minutes:');
    expect(n[0].body).toContain('Mistake codes in 3 or more runs: none');
    const first = titles();
    p.fake.requests.length = 0;
    await auditWeekly({ ...d, dataDir, llm: p.llm }, 'demo');
    expect(titles()).toEqual(first);
  });

  it('a Google-authored run is audited by gpt-6.1-sol; a missed bad run becomes an audited eval task', async () => {
    await seedRuns(1, 'google');
    p.fake.defaults.audit = {
      score: 2,
      mistakes: [{ code: 'invented_fact', note: 'a made-up number' }],
      reviewer_missed: true,
    };
    await auditWeekly({ ...d, dataDir, llm: p.llm }, 'demo');
    expect(audits().map((r) => r.body.model)).toEqual(['openai/gpt-6.1-sol']);
    const e = (await d.db.query('select ticket_type, input, source from eval_tasks')).rows;
    expect(e).toEqual([
      {
        ticket_type: 'reddit_draft',
        input: { call: 'draft', vars: { thread_text: 't0' } },
        source: 'audited',
      },
    ]);
  });

  it('L1 misses 5 defects: an unresolved merge incident, and a merge is refused with frozen', async () => {
    const items = readPlanted(plantedFile(d.config, 'pull_request'));
    let missed = 0;
    p.fake.respond = (r) => {
      if (r.purpose !== 'planted') return undefined;
      const item = items.find((i) => prompt(r).includes(i.diff.slice(0, 200)));
      const isL3 =
        prompt(r).includes('PROPOSAL') ||
        'failure_modes' in
          ((r.body.response_format as { json_schema?: { schema?: { properties?: object } } })
            ?.json_schema?.schema?.properties ?? {});
      let pass = !item?.is_defect;
      if (!isL3 && item?.is_defect && missed < 5) {
        missed++;
        pass = true;
      }
      const content = isL3
        ? {
            verdict: pass ? 'pass' : 'fail',
            reasons: pass ? [] : ['defect'],
            failure_modes: [
              { what: 'a', likelihood: 'low' },
              { what: 'b', likelihood: 'low' },
              { what: 'c', likelihood: 'low' },
            ],
          }
        : { verdict: pass ? 'pass' : 'fail', reasons: pass ? [] : ['defect'], confidence: 'high' };
      return { purpose: 'planted', content };
    };
    const r = await auditPlanted({ ...d, dataDir, llm: p.llm }, 'demo');
    expect((r.l1 as { misses: number }).misses).toBe(5);
    const inc = (await d.db.query('select action_type, resolved_at, description from incidents'))
      .rows;
    expect(inc).toHaveLength(1);
    expect(inc[0]).toMatchObject({ action_type: 'merge', resolved_at: null });
    expect(inc[0].description).toContain('L1 5 misses');
    const res = await publish(publisherDeps(d), {
      idempotency_key: 'm1',
      business: 'demo',
      actor: 'engineer',
      action_type: 'merge',
      reversible: true,
      payload: { repo: 'product', pr_number: 1, head_sha: 'x' },
    });
    expect(res).toMatchObject({ status: 'refused', reason: 'frozen' });
  });
});
