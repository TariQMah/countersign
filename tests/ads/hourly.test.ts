import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { experimentStart } from '../../src/chief/experiments.js';
import { getBusiness } from '../../src/db/entities.js';
import type { PublisherClient } from '../../src/publisher/client.js';
import { adsSync } from '../../src/publisher/ads/sync.js';
import { publish } from '../../src/publisher/publish.js';
import { decideApproval } from '../../src/publisher/service.js';
import { runJob } from '../../src/scheduler/runner.js';
import type { FakeAdPlatform } from '../../src/testing/fake-ads.js';
import { M, activeCampaign, adsSetup, setBudget } from '../helpers/ads.js';
import type { TestDeps } from '../helpers/deps.js';
import type { publisherDeps } from '../helpers/publisher.js';

describe('hourly ads job', () => {
  let d: TestDeps;
  let p: ReturnType<typeof publisherDeps> & { extras: Record<string, unknown> };
  let ads: FakeAdPlatform;
  let client: PublisherClient;
  beforeEach(async () => {
    ({ d, p, ads } = await adsSetup('2026-12-05T10:20:00Z'));
    client = {
      publish: (r) => publish(p, r),
      decide: (id, x) => decideApproval(p, id, x),
      post: async <T>(path: string, body: unknown) => {
        if (path !== '/v1/ads/sync') throw new Error(path);
        return (await adsSync(p, (body as { business: string }).business)) as T;
      },
    };
  });
  afterEach(async () => d.testDb.drop());

  const run = (name = 'ads:hourly') =>
    runJob({ ...d, dataDir: p.dataDir, publisher: client }, name);
  const status = async (id: string) =>
    (await d.db.query('select status from ad_campaigns where id = $1', [id])).rows[0].status;
  const signups = async (slug: string, n: number) => {
    const b = await getBusiness(d.db, 'demo');
    for (let i = 0; i < n; i++)
      await d.db.query(
        `insert into demand_events (business_id, step, email_hash, utm_source, utm_campaign, occurred_at, external_ref)
         values ($1, 'signup', 'h', 'reddit_ads', $2, '2026-12-03T10:00:00Z', $3)`,
        [b.id, slug, `${slug}-${i}`],
      );
  };
  const experiment = async () =>
    (
      await experimentStart(d, {
        business: 'demo',
        hypothesis: 'Ad test t',
        metric: 'cost_per_signup_musd',
        budgetUsd: 1000,
        stopRule: {
          metric: 'spend_musd',
          op: '>=',
          value: 1000 * M,
          min_sample: 0,
          sample: 'days',
          utm_campaign: 't',
        },
      })
    ).id as string;

  it('budget 100 and a month spend of 86 pauses every campaign, with one notification', async () => {
    await setBudget(d, 100);
    const a = await activeCampaign(d, ads, p.dataDir, { slug: 'b-v1' });
    const b = await activeCampaign(d, ads, p.dataDir, { slug: 'b-v2' });
    ads.setStats(a.externalId, '2026-12-03', { spendMusd: 50 * M, impressions: 10, clicks: 1 });
    ads.setStats(b.externalId, '2026-12-04', { spendMusd: 36 * M, impressions: 10, clicks: 1 });
    await run();
    await run();
    expect([await status(a.id), await status(b.id)]).toEqual(['paused', 'paused']);
    expect(ads.campaigns.get(a.externalId)!.status).toBe('paused');
    const n = (await d.db.query("select body from notifications where kind = 'ads_paused_budget'"))
      .rows;
    expect(n).toHaveLength(1);
  });

  it('click rates 2.0%, 1.5% and 0.8% at 1,000 impressions pause only the third', async () => {
    await setBudget(d, 1000);
    const e = await experiment();
    const c = [];
    for (const [i, clicks] of [20, 15, 8].entries()) {
      const x = await activeCampaign(d, ads, p.dataDir, { slug: `t-v${i + 1}`, experimentId: e });
      ads.setStats(x.externalId, '2026-12-04', { spendMusd: M, impressions: 1000, clicks });
      c.push(x);
    }
    await run();
    expect(await Promise.all(c.map((x) => status(x.id)))).toEqual(['active', 'active', 'paused']);
  });

  it('spend per signup 4, 5 and 7 dollars at 20 signups pauses only the third', async () => {
    await setBudget(d, 1000);
    const e = await experiment();
    const c = [];
    for (const [i, cps] of [4, 5, 7].entries()) {
      const x = await activeCampaign(d, ads, p.dataDir, { slug: `t-v${i + 1}`, experimentId: e });
      ads.setStats(x.externalId, '2026-12-04', {
        spendMusd: cps * 20 * M,
        impressions: 100,
        clicks: 5,
      });
      await signups(`t-v${i + 1}`, 20);
      c.push(x);
    }
    await run();
    expect(await Promise.all(c.map((x) => status(x.id)))).toEqual(['active', 'active', 'paused']);
  });

  it('two variants where one has 900 impressions: nothing is paused', async () => {
    await setBudget(d, 1000);
    const e = await experiment();
    const a = await activeCampaign(d, ads, p.dataDir, { slug: 't-v1', experimentId: e });
    const b = await activeCampaign(d, ads, p.dataDir, { slug: 't-v2', experimentId: e });
    ads.setStats(a.externalId, '2026-12-04', { spendMusd: M, impressions: 2000, clicks: 40 });
    ads.setStats(b.externalId, '2026-12-04', { spendMusd: M, impressions: 900, clicks: 1 });
    await run();
    expect([await status(a.id), await status(b.id)]).toEqual(['active', 'active']);
  });

  it('run twice the day after a campaign spent 12 dollars: one ad_spend row of 12,000,000', async () => {
    await setBudget(d, 1000);
    const a = await activeCampaign(d, ads, p.dataDir, { slug: 'l-v1' });
    ads.setStats(a.externalId, '2026-12-04', { spendMusd: 12 * M, impressions: 500, clicks: 9 });
    ads.setStats(a.externalId, '2026-12-05', { spendMusd: 3 * M, impressions: 100, clicks: 1 });
    await run();
    await run();
    const rows = (
      await d.db.query(
        `select amount_musd, occurred_on::text as day, source, external_ref from ledger_entries where category = 'ad_spend'`,
      )
    ).rows;
    expect(rows).toEqual([
      {
        amount_musd: 12 * M,
        day: '2026-12-04',
        source: 'reddit_ads',
        external_ref: `${a.id}:2026-12-04`,
      },
    ]);
  });

  it('three sync failures in a row send ads_sync_failed once; ended campaigns are ended', async () => {
    await setBudget(d, 1000);
    const a = await activeCampaign(d, ads, p.dataDir, { slug: 'f-v1', end: '2026-12-04' });
    await activeCampaign(d, ads, p.dataDir, { slug: 'f-v2' });
    ads.failNext = 3;
    for (let i = 0; i < 4; i++) await run();
    expect(
      (await d.db.query("select body from notifications where kind = 'ads_sync_failed'")).rows,
    ).toHaveLength(1);
    expect(await status(a.id)).toBe('ended');
  });

  it('an experiment stopped by experiments:check pauses both its campaigns', async () => {
    await setBudget(d, 1000);
    const e = (
      await experimentStart(d, {
        business: 'demo',
        hypothesis: 'Ad test s',
        metric: 'cost_per_signup_musd',
        budgetUsd: 20,
        stopRule: {
          metric: 'spend_musd',
          op: '>=',
          value: 20 * M,
          min_sample: 0,
          sample: 'days',
          utm_campaign: 's',
        },
      })
    ).id as string;
    const a = await activeCampaign(d, ads, p.dataDir, { slug: 's-v1', experimentId: e });
    const b = await activeCampaign(d, ads, p.dataDir, { slug: 's-v2', experimentId: e });
    await d.db.query(
      `insert into ad_spend_daily (ad_campaign_id, day, spend_musd, impressions, clicks)
       values ($1, '2026-12-05', $3, 10, 1), ($2, '2026-12-05', $3, 10, 1)`,
      [a.id, b.id, 10 * M],
    );
    await d.db.query(`update experiments set started_at = '2026-12-04T00:00:00Z'`);
    await run('experiments:check');
    expect((await d.db.query('select status from experiments')).rows[0].status).toBe('stopped');
    expect([await status(a.id), await status(b.id)]).toEqual(['paused', 'paused']);
  });
});
