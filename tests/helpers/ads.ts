import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getBusiness } from '../../src/db/entities.js';
import type { AdVariant } from '../../src/publisher/handlers/ads.js';
import type { PublishRequest } from '../../src/publisher/types.js';
import { saveArtifact } from '../../src/review/artifacts.js';
import { insertReview } from '../../src/review/reviews.js';
import { FakeAdPlatform } from '../../src/testing/fake-ads.js';
import { makeDeps, tempConfigDir, type TestDeps } from './deps.js';
import { publisherDeps } from './publisher.js';

export const M = 1_000_000;

/** Deps with an ads-ready config dir (an image in ad_images/) and a FakeAdPlatform publisher. */
export async function adsSetup(now = '2026-12-01T12:00:00Z') {
  const dir = tempConfigDir();
  writeFileSync(join(dir, 'businesses/demo/ad_images/hero.png'), 'png');
  const d = await makeDeps({ configDir: dir, now });
  const ads = new FakeAdPlatform();
  const p = { ...publisherDeps(d), extras: { ads, adsConfigured: true } };
  return { d, p, ads, dir };
}

export async function setBudget(d: TestDeps, usd: number) {
  await d.db.query('update businesses set ad_budget_monthly_musd = $1', [usd * M]);
}

export async function trust(d: TestDeps, action: string) {
  const b = await getBusiness(d.db, 'demo');
  await d.db.query(
    `insert into action_trust (business_id, action_type, mode, clean_approvals) values ($1, $2, 'act_then_report', 30)
     on conflict (business_id, action_type) do update set mode = 'act_then_report'`,
    [b.id, action],
  );
}

let n = 0;
export function variant(over: Partial<AdVariant> = {}): AdVariant {
  const slug = over.campaign_slug ?? `test-v${++n}`;
  return {
    headline: 'Invoices in two minutes',
    body: 'Send a clean invoice from your phone.',
    image: 'hero.png',
    landing_url: `https://example.com/?utm_source=reddit_ads&utm_medium=paid&utm_campaign=${slug}&utm_content=v1`,
    campaign_slug: slug,
    daily_budget_musd: 5 * M,
    start_date: '2026-12-02',
    end_date: '2026-12-08',
    ...over,
  };
}

/** Saves an ad_variant artifact and returns a publish request for it. */
export async function createReq(
  d: TestDeps,
  dataDir: string,
  v: AdVariant,
  over: Partial<PublishRequest> = {},
): Promise<PublishRequest> {
  const b = await getBusiness(d.db, 'demo');
  const a = await saveArtifact(d.db, dataDir, {
    business: b,
    kind: 'ad_variant',
    content: JSON.stringify(v),
    summary: v.headline,
  });
  // L1 and L3 have passed, as the ad_variants workflow requires.
  for (const level of ['L1', 'L3'] as const)
    await insertReview(d.db, {
      artifact: a,
      level,
      reviewer: level === 'L1' ? 'gpt-6-luna' : 'gemini-4-neon',
      verdict: 'pass',
      reasons: [],
    });
  return {
    idempotency_key: `adcreate:${a.sha256}`,
    business: 'demo',
    actor: 'growth',
    action_type: 'ad_campaign_create',
    artifact_id: a.id,
    reversible: true,
    payload: {},
    ...over,
  };
}

/** Inserts an active campaign row (and a FakeAdPlatform campaign) directly. */
export async function activeCampaign(
  d: TestDeps,
  ads: FakeAdPlatform,
  dataDir: string,
  o: { slug: string; dailyUsd?: number; start?: string; end?: string; experimentId?: string },
): Promise<{ id: string; externalId: string }> {
  const b = await getBusiness(d.db, 'demo');
  const v = variant({ campaign_slug: o.slug });
  const a = await saveArtifact(d.db, dataDir, {
    business: b,
    kind: 'ad_variant',
    content: JSON.stringify(v),
    summary: v.headline,
  });
  const { externalId } = await ads.createCampaign({
    name: o.slug,
    dailyBudgetMusd: (o.dailyUsd ?? 5) * M,
    startDate: o.start ?? '2026-12-01',
    endDate: o.end ?? '2026-12-10',
    headline: v.headline,
    body: v.body,
    imagePath: 'hero.png',
    landingUrl: v.landing_url,
    targeting: { subreddits: ['SaaS'], countries: ['US'] },
  });
  const r = await d.db.query(
    `insert into ad_campaigns (business_id, platform, external_id, slug, name, daily_budget_musd, start_date,
       end_date, status, variant_artifact_id, experiment_id)
     values ($1, 'reddit_ads', $2, $3, $3, $4, $5, $6, 'active', $7, $8) returning id`,
    [
      b.id,
      externalId,
      o.slug,
      (o.dailyUsd ?? 5) * M,
      o.start ?? '2026-12-01',
      o.end ?? '2026-12-10',
      a.id,
      o.experimentId ?? null,
    ],
  );
  return { id: r.rows[0].id, externalId };
}
