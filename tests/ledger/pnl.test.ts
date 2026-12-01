import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ledgerAdd } from '../../src/ledger/ledger.js';
import { isoWeekOf, isoWeekRange, pnl, pnlText } from '../../src/ledger/pnl.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('profit and loss', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps();
  });
  afterEach(async () => d.testDb.drop());

  it('ISO weeks', () => {
    expect(isoWeekRange('2026-W49').from.toISOString()).toBe('2026-11-30T00:00:00.000Z');
    expect(isoWeekRange('2026-W01').from.toISOString()).toBe('2025-12-29T00:00:00.000Z');
    expect(isoWeekOf(new Date('2026-12-06T23:59:00Z'))).toBe('2026-W49');
    expect(isoWeekOf(new Date('2027-01-01T00:00:00Z'))).toBe('2026-W53');
    expect(() => isoWeekRange('2026-49')).toThrow();
  });

  async function signups(n: number, source = 'reddit') {
    const b = (await d.db.query('select id from businesses')).rows[0].id;
    for (let i = 0; i < n; i++)
      await d.db.query(
        `insert into demand_events (business_id, step, email_hash, utm_source, occurred_at, external_ref) values ($1, 'signup', 'h', $2, '2026-12-01T10:00:00Z', $3)`,
        [b, source, `t:${source}:${i}`],
      );
  }

  it('margin 20,000,000 and cost per signup 3,000,000; with 0 signups, no result yet', async () => {
    const add = (category: string, usd: string, ref: string, extra = {}) =>
      ledgerAdd(d, {
        business: 'demo',
        category,
        usd,
        date: '2026-12-02',
        source: 'test',
        ref,
        ...extra,
      });
    await add('revenue', '50', 'r1');
    await add('ad_spend', '20', 'a1');
    await add('model_spend', '4', 'm1', { agent: 'growth' });
    await add('model_spend', '6', 'm2', { agent: 'engineer' });
    expect((await pnl(d, 'demo', '2026-W49')).cost_per_signup).toBe('no result yet');
    await signups(6, 'reddit');
    await signups(2, 'reddit_ads');
    const p = await pnl(d, 'demo', '2026-W49');
    expect(p.contribution_margin).toBe(20_000_000);
    expect(p.cost_per_signup).toBe(3_000_000);
    expect(p.revenue).toBe(50_000_000);
    expect(p.costs).toMatchObject({ ad_spend: 20_000_000, model_spend: 10_000_000 });
    expect(p.demand).toEqual({ signup: 8, pricing_answer: 0, deposit: 0 });
    expect(p.demand_by_source).toEqual([
      { utm_source: 'reddit', signup: 6 },
      { utm_source: 'reddit_ads', signup: 2 },
    ]);
    expect(p.by_agent.find((a) => a.agent === 'engineer')).toEqual({
      agent: 'engineer',
      model_spend: 6_000_000,
      tickets_done: 0,
    });
    expect(await pnl(d, 'demo', '2026-W48')).toMatchObject({
      revenue: 0,
      cost_per_signup: 'no result yet',
    });
    expect(pnlText(p)).toMatch(/contribution margin\s+\$20\.00/);
  });
});
