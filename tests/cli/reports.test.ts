import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { costByMonth, costByTicket, llmPing } from '../../src/cli/commands/reports.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { openCeilings, req, startProxy, type ProxyHarness } from '../helpers/llm.js';

describe('cost report', () => {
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

  it('totals equal the sums of the underlying rows', async () => {
    const agent = (await d.db.query("select id from agents where slug = 'engineer'")).rows[0].id;
    const b = (await d.db.query('select id from businesses')).rows[0].id;
    const run = (
      await d.db.query(
        "insert into runs (ticket_id, agent_id, status) values ('T-1', $1, 'succeeded') returning id",
        [agent],
      )
    ).rows[0].id;
    p.fake.enqueue(
      { purpose: 'work', usage: { prompt: 1000, completion: 500 } },
      { purpose: 'l1', usage: { prompt: 2000, completion: 100 } },
    );
    await p.llm(req({ actor: 'engineer', run_id: run }));
    await p.llm(req({ actor: 'engineer', run_id: run, purpose: 'l1', model: 'gpt-6-luna' }));
    await d.db.query(
      `insert into seat_usage (run_id, business_id, agent_id, seat, effort, tokens_in, tokens_out, wall_seconds, exit_code)
       values ($1, $2, $3, 'codex', 'medium', 5000, 700, 42, 0)`,
      [run, b, agent],
    );
    const r = await costByTicket(d, 'T-1');
    const sum = (
      await d.db.query('select sum(cost_musd)::bigint as s from llm_calls where run_id = $1', [run])
    ).rows[0].s;
    expect(r.model_cost_musd).toBe(sum);
    expect(r.by_model).toEqual([
      { model: 'gpt-6-luna', purpose: 'l1', calls: 1, cost_musd: 250 },
      { model: 'gpt-6.1-terra', purpose: 'work', calls: 1, cost_musd: 3500 },
    ]);
    expect(r.seat_runs).toEqual([
      { seat: 'codex', effort: 'medium', tokens_in: 5000, tokens_out: 700, wall_seconds: 42 },
    ]);

    const month = await costByMonth(d, 'demo', '2026-12');
    expect(month.total_musd).toBe(3750);
    expect(month.by_agent).toEqual([{ agent: 'engineer', cost_musd: 3750 }]);
    expect(month.by_purpose).toEqual([
      { purpose: 'l1', cost_musd: 250 },
      { purpose: 'work', cost_musd: 3500 },
    ]);
    expect((await costByMonth(d, 'demo', '2026-11')).total_musd).toBe(0);
  });

  it('llm ping sends one bakeoff call as system with effort none', async () => {
    p.fake.enqueue({ purpose: 'bakeoff', content: 'ok' });
    const r = await llmPing({ ...d, llm: p.llm }, 'demo', 'gpt-6-luna');
    expect(r.response).toBe('ok');
    const row = (await d.db.query('select actor, purpose, effort from llm_calls')).rows[0];
    expect(row).toEqual({ actor: 'system', purpose: 'bakeoff', effort: 'none' });
  });
});
