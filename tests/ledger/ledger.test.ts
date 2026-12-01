import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ledgerAdd } from '../../src/ledger/ledger.js';
import { runJob } from '../../src/scheduler/runner.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('ledger', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps({ now: '2026-12-02T00:10:00Z' });
  });
  afterEach(async () => d.testDb.drop());

  async function call(actor: string, cost: number, at: string) {
    const b = (await d.db.query('select id from businesses')).rows[0].id;
    await d.db.query(
      `insert into llm_calls (business_id, actor, purpose, model, vendor, provider, effort, data_class, tokens_in, tokens_cached,
         tokens_out, tokens_reasoning, cost_musd, session_id, ok, created_at)
       values ($1, $2, 'work', 'gpt-6-luna', 'openai', 'openai', 'low', 'none', 1, 0, 1, 0, $3, 's', true, $4)`,
      [b, actor, cost, at],
    );
  }

  it('ledger:rollup run twice gives two model_spend rows equal to the llm_calls sums', async () => {
    await call('engineer', 1000, '2026-12-01T03:00:00Z');
    await call('engineer', 500, '2026-12-01T22:00:00Z');
    await call('growth', 700, '2026-12-01T10:00:00Z');
    await call('growth', 9999, '2026-12-02T00:01:00Z'); // today: not rolled up
    await runJob({ ...d, dataDir: '/tmp' }, 'ledger:rollup');
    await runJob({ ...d, dataDir: '/tmp' }, 'ledger:rollup');
    const rows = (
      await d.db.query(
        `select l.amount_musd, l.external_ref, l.occurred_on, a.slug as agent, t.slug as team from ledger_entries l
         left join agents a on a.id = l.agent_id left join teams t on t.id = l.team_id order by l.external_ref`,
      )
    ).rows;
    expect(rows).toEqual([
      {
        amount_musd: 1500,
        external_ref: 'demo:engineer:2026-12-01',
        occurred_on: '2026-12-01',
        agent: 'engineer',
        team: 'build',
      },
      {
        amount_musd: 700,
        external_ref: 'demo:growth:2026-12-01',
        occurred_on: '2026-12-01',
        agent: 'growth',
        team: 'market',
      },
    ]);
  });

  it('ledger add inserts one row; a duplicate source and ref is an error', async () => {
    const r = await ledgerAdd(d, {
      business: 'demo',
      category: 'seat',
      usd: '20',
      date: '2026-12-01',
      source: 'owner',
      ref: 'chatgpt-dec',
      team: 'build',
    });
    expect(r.amount_musd).toBe(20_000_000);
    await expect(
      ledgerAdd(d, {
        business: 'demo',
        category: 'seat',
        usd: '20',
        date: '2026-12-01',
        source: 'owner',
        ref: 'chatgpt-dec',
      }),
    ).rejects.toMatchObject({ code: 'duplicate_ref' });
    await expect(
      ledgerAdd(d, {
        business: 'demo',
        category: 'lunch',
        usd: '1',
        date: '2026-12-01',
        source: 'owner',
        ref: 'x',
      }),
    ).rejects.toMatchObject({ code: 'bad_category' });
  });
});
