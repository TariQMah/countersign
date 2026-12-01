import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getBusiness } from '../../src/db/entities.js';
import { budgetAllows } from '../../src/publisher/handlers/ads.js';
import { publish } from '../../src/publisher/publish.js';
import { decideApproval } from '../../src/publisher/service.js';
import type { FakeAdPlatform } from '../../src/testing/fake-ads.js';
import {
  M,
  activeCampaign,
  adsSetup,
  createReq,
  setBudget,
  trust,
  variant,
} from '../helpers/ads.js';
import type { TestDeps } from '../helpers/deps.js';
import type { publisherDeps } from '../helpers/publisher.js';

describe('publisher handlers', () => {
  let d: TestDeps;
  let p: ReturnType<typeof publisherDeps> & { extras: Record<string, unknown> };
  let ads: FakeAdPlatform;
  beforeEach(async () => {
    ({ d, p, ads } = await adsSetup());
  });
  afterEach(async () => d.testDb.drop());

  it('the budget example: 10 a day for 14 days is refused, 9 a day is allowed', () => {
    const base = {
      budgetMusd: 300 * M,
      monthSpendMusd: 120 * M,
      today: '2026-12-01',
      active: [{ dailyBudgetMusd: 5 * M, endDate: '2026-12-10' }],
    };
    const next = (daily: number) => ({
      dailyBudgetMusd: daily * M,
      startDate: '2026-12-01',
      endDate: '2026-12-14',
    });
    expect(budgetAllows({ ...base, next: next(10) })).toMatchObject({
      allowed: false,
      c: 50 * M,
      n: 140 * M,
    });
    expect(budgetAllows({ ...base, next: next(9) })).toMatchObject({ allowed: true, n: 126 * M });
    expect(
      budgetAllows({ ...base, budgetMusd: 0, monthSpendMusd: 0, active: [], next: next(1) }),
    ).toMatchObject({ allowed: false });
  });

  it('through the publisher: ad_budget_exceeded, then executed', async () => {
    await setBudget(d, 300);
    await trust(d, 'ad_campaign_create');
    const b = await getBusiness(d.db, 'demo');
    const old = await activeCampaign(d, ads, p.dataDir, { slug: 'old-v1', end: '2026-12-10' });
    await d.db.query(
      `insert into ad_spend_daily (ad_campaign_id, day, spend_musd, impressions, clicks) values ($1, '2026-12-01', $2, 0, 0)`,
      [old.id, 120 * M],
    );
    d.setNow('2026-12-01T12:00:00Z');
    // today 12-01; active: 5/day through 12-10 = 10 days = 50
    const v10 = variant({
      daily_budget_musd: 10 * M,
      start_date: '2026-12-01',
      end_date: '2026-12-14',
    });
    expect(await publish(p, await createReq(d, p.dataDir, v10))).toMatchObject({
      status: 'refused',
      reason: 'ad_budget_exceeded',
    });
    const v9 = variant({
      daily_budget_musd: 9 * M,
      start_date: '2026-12-01',
      end_date: '2026-12-14',
    });
    expect(await publish(p, await createReq(d, p.dataDir, v9))).toMatchObject({
      status: 'executed',
    });
    expect(b.id).toBeTruthy();
  });

  it('starting on the 25th of a 30-day month counts 6 days', () => {
    expect(
      budgetAllows({
        budgetMusd: 100 * M,
        monthSpendMusd: 0,
        today: '2026-11-20',
        active: [],
        next: { dailyBudgetMusd: 10 * M, startDate: '2026-11-25', endDate: '2026-12-08' },
      }),
    ).toMatchObject({ allowed: true, n: 60 * M });
  });

  it('too_many_active, bad_schedule, business_stop_review, bad_landing_url (and the other refusals)', async () => {
    await setBudget(d, 1000);
    const refused = async (v = variant(), over = {}) =>
      (await publish(p, await createReq(d, p.dataDir, v, over))).reason;
    for (let i = 1; i <= 3; i++) await activeCampaign(d, ads, p.dataDir, { slug: `busy-v${i}` });
    expect(await refused()).toBe('too_many_active');
    await d.db.query(`update ad_campaigns set status = 'paused' where slug = 'busy-v3'`);
    expect(await refused(variant({ start_date: '2026-12-02', end_date: '2026-12-16' }))).toBe(
      'bad_schedule',
    );
    expect(await refused(variant({ start_date: '2026-11-30', end_date: '2026-12-02' }))).toBe(
      'bad_schedule',
    );
    await d.db.query('update businesses set stop_review_open = true');
    expect(await refused()).toBe('business_stop_review');
    await d.db.query('update businesses set stop_review_open = false');
    expect(
      await refused(
        variant({
          campaign_slug: 'x-v1',
          landing_url:
            'https://evil.example.org/?utm_source=reddit_ads&utm_campaign=x-v1&utm_content=v1',
        }),
      ),
    ).toBe('bad_landing_url');
    expect(
      await refused(
        variant({
          campaign_slug: 'y-v1',
          landing_url: 'https://example.com/?utm_source=reddit&utm_campaign=y-v1',
        }),
      ),
    ).toBe('bad_landing_url');
    expect(await refused(variant({ image: 'nope.png' }))).toBe('missing_image');
    p.extras = { ...p.extras, adsConfigured: false };
    expect(await refused()).toBe('not_configured');
  });

  it('ask_first → awaiting_owner; after /approve the campaign exists and the row is active', async () => {
    await setBudget(d, 300);
    const req = await createReq(d, p.dataDir, variant({ campaign_slug: 'launch-v1' }), {
      payload: {},
    });
    const r = await publish(p, req);
    expect(r).toMatchObject({ status: 'awaiting_owner' });
    expect(ads.campaigns.size).toBe(0);
    const dec = await decideApproval(p, r.approval_id!, 'approved');
    expect(dec.result).toMatchObject({ status: 'executed' });
    expect(ads.campaigns.size).toBe(1);
    const row = (await d.db.query('select status, slug, daily_budget_musd from ad_campaigns'))
      .rows[0];
    expect(row).toEqual({ status: 'active', slug: 'launch-v1', daily_budget_musd: 5 * M });
  });

  it('ad_campaign_create by the system is refused', async () => {
    await setBudget(d, 300);
    const req = await createReq(d, p.dataDir, variant(), { actor: 'system' });
    expect(await publish(p, req)).toMatchObject({
      status: 'refused',
      reason: 'system_not_allowed',
    });
  });

  it('ad_campaign_pause and ad_budget_raise', async () => {
    const c = await activeCampaign(d, ads, p.dataDir, { slug: 'p-v1' });
    const pause = (key: string, id: string) =>
      publish(p, {
        idempotency_key: key,
        business: 'demo',
        actor: 'system',
        action_type: 'ad_campaign_pause',
        reversible: true,
        payload: { ad_campaign_id: id },
      });
    expect(await pause('p1', c.id)).toMatchObject({ status: 'executed' });
    expect(ads.campaigns.get(c.externalId)!.status).toBe('paused');
    expect(await pause('p2', c.id)).toMatchObject({ status: 'executed' });
    expect(await pause('p3', '00000000-0000-0000-0000-000000000000')).toMatchObject({
      reason: 'unknown_campaign',
    });

    await setBudget(d, 100);
    const raise = (key: string, usd: number) =>
      publish(p, {
        idempotency_key: key,
        business: 'demo',
        actor: 'growth',
        action_type: 'ad_budget_raise',
        reversible: true,
        payload: { new_budget_musd: usd * M },
      });
    expect(await raise('r1', 50)).toMatchObject({ reason: 'not_a_raise' });
    const r = await raise('r2', 150);
    expect(r).toMatchObject({ status: 'awaiting_owner' });
    await decideApproval(p, r.approval_id!, 'approved');
    expect(
      (await d.db.query('select ad_budget_monthly_musd from businesses')).rows[0]
        .ad_budget_monthly_musd,
    ).toBe(150 * M);
  });
});
