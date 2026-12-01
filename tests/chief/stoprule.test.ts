import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { businessContinue, stopRuleSet } from '../../src/chief/stoprule.js';
import { getBusiness } from '../../src/db/entities.js';
import { publish } from '../../src/publisher/publish.js';
import { runJob } from '../../src/scheduler/runner.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { publisherDeps } from '../helpers/publisher.js';
import { FakeAdPlatform } from '../../src/testing/fake-ads.js';

describe('business stop rule', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps({ now: '2026-12-01T00:20:00Z' });
  });
  afterEach(async () => d.testDb.drop());

  const flag = async () =>
    (await d.db.query('select stop_review_open from businesses')).rows[0].stop_review_open;
  const run = (name: string) => runJob({ ...d, dataDir: '/tmp' }, name);

  it('one day after stop_date the review opens, chief:weekly skips, and continue needs a reason', async () => {
    await stopRuleSet(d, { business: 'demo', date: '2026-11-30', budgetUsd: '500' });
    const b = await getBusiness(d.db, 'demo');
    await d.db.query(
      `insert into ledger_entries (business_id, category, amount_musd, occurred_on, source, external_ref)
       values ($1, 'revenue', 30000000, '2026-11-20', 'manual', 'r1'),
              ($1, 'tool', 12000000, '2026-11-21', 'manual', 't1')`,
      [b.id],
    );
    await run('business:stopcheck');
    await run('business:stopcheck');
    expect(await flag()).toBe(true);
    const n = (
      await d.db.query("select body from notifications where kind = 'business_stop_review'")
    ).rows;
    expect(n).toHaveLength(1);
    expect(n[0].body).toContain('Total revenue $30.00, total costs $12.00.');
    expect(n[0].body).toContain('0 signups');

    d.setNow('2026-12-07T05:00:00Z');
    await run('chief:weekly');
    expect(d.cp.tickets.size).toBe(0);

    // the publisher refuses new ad spend while the review is open
    const p = { ...publisherDeps(d), extras: { ads: new FakeAdPlatform(), adsConfigured: true } };
    expect(
      await publish(p, {
        idempotency_key: 'k1',
        business: 'demo',
        actor: 'growth',
        action_type: 'ad_campaign_create',
        reversible: true,
        payload: {},
      }),
    ).toMatchObject({ status: 'refused', reason: 'business_stop_review' });

    await expect(
      businessContinue(d, { business: 'demo', date: '2027-03-01', budgetUsd: '900' }),
    ).rejects.toMatchObject({ code: 'reason_required' });
    await expect(
      businessContinue(d, { business: 'demo', reason: 'Deposits are coming', date: '2027-03-01' }),
    ).rejects.toMatchObject({ code: 'bad_args' });
    expect(await flag()).toBe(true);
    await businessContinue(d, {
      business: 'demo',
      reason: 'Deposits are coming',
      date: '2027-03-01',
      budgetUsd: '900',
    });
    expect(await flag()).toBe(false);
    expect(
      (await d.db.query('select stop_date, stop_budget_musd from businesses')).rows[0],
    ).toEqual({ stop_date: '2027-03-01', stop_budget_musd: 900_000_000 });
    await run('chief:weekly');
    expect(d.cp.tickets.size).toBe(1);
  });

  it('opens when costs reach the stop budget', async () => {
    await stopRuleSet(d, { business: 'demo', date: '2027-06-01', budgetUsd: '10' });
    await run('business:stopcheck');
    expect(await flag()).toBe(false);
    const b = await getBusiness(d.db, 'demo');
    await d.db.query(
      `insert into ledger_entries (business_id, category, amount_musd, occurred_on, source, external_ref)
       values ($1, 'seat', 10000000, '2026-11-21', 'manual', 's1')`,
      [b.id],
    );
    await run('business:stopcheck');
    expect(await flag()).toBe(true);
  });
});
