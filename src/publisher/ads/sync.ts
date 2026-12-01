import { getBusiness } from '../../db/entities.js';
import { PlatformError } from '../../errors.js';
import type { AdsExtras } from '../handlers/ads.js';
import type { PublisherDeps } from '../types.js';
import type { AdPlatform } from './port.js';

const toDay = (d: Date) => d.toISOString().slice(0, 10);

function platformFor(deps: PublisherDeps, business: string): AdPlatform {
  const x = (deps.extras ?? {}) as AdsExtras;
  const p = x.adsFor ? x.adsFor(business) : x.ads;
  if (!p || !x.adsConfigured) throw new PlatformError('not_configured', 'no ad platform');
  return p;
}

/**
 * POST /v1/ads/sync: stats for every active campaign from the first of the UTC month
 * through today into ad_spend_daily; campaigns past their end_date become ended.
 */
export async function adsSync(
  deps: PublisherDeps,
  business: string,
): Promise<{ month_spend_musd: number }> {
  const b = await getBusiness(deps.db, business);
  const today = toDay(deps.clock());
  const monthStart = `${today.slice(0, 7)}-01`;
  const active = await deps.db.query<{ id: string; external_id: string }>(
    `select id, external_id from ad_campaigns where business_id = $1 and status = 'active' order by id`,
    [b.id],
  );
  if (active.rows.length) {
    const ads = platformFor(deps, business);
    for (const c of active.rows) {
      const stats = await ads.getDailyStats(c.external_id, monthStart, today);
      for (const s of stats)
        await deps.db.query(
          `insert into ad_spend_daily (ad_campaign_id, day, spend_musd, impressions, clicks)
           values ($1, $2, $3, $4, $5)
           on conflict (ad_campaign_id, day) do update
             set spend_musd = $3, impressions = $4, clicks = $5`,
          [c.id, s.day, s.spendMusd, s.impressions, s.clicks],
        );
    }
  }
  await deps.db.query(
    `update ad_campaigns set status = 'ended' where business_id = $1 and status <> 'ended' and end_date < $2::date`,
    [b.id, today],
  );
  const spend = await deps.db.query(
    `select coalesce(sum(s.spend_musd), 0) as n from ad_spend_daily s
       join ad_campaigns c on c.id = s.ad_campaign_id
      where c.business_id = $1 and s.day >= $2::date and s.day <= $3::date`,
    [b.id, monthStart, today],
  );
  return { month_spend_musd: Number(spend.rows[0].n) };
}
