import type { Queryable } from '../db/pool.js';
import { insertNotification } from '../notifier/notify.js';
import { publisherClient, type PublisherClient } from '../publisher/client.js';
import { registerJob, type SchedulerDeps } from './jobs.js';

const toDay = (d: Date) => d.toISOString().slice(0, 10);
const SYNC_FAILURES_TO_NOTIFY = 3;

function publisherOf(deps: SchedulerDeps): PublisherClient {
  return deps.publisher ?? publisherClient();
}

/** Asks the publisher, as the system, to pause one campaign. Pausing twice does nothing. */
export async function pauseCampaign(
  deps: SchedulerDeps,
  business: string,
  campaignId: string,
  why: string,
) {
  return publisherOf(deps).publish({
    idempotency_key: `adpause:${campaignId}`,
    business,
    actor: 'system',
    action_type: 'ad_campaign_pause',
    reversible: true,
    payload: { ad_campaign_id: campaignId, reason: why },
  });
}

interface CampaignStats {
  id: string;
  slug: string;
  experiment_id: string | null;
  impressions: number;
  clicks: number;
  spend_musd: number;
  signups: number;
}

async function activeStats(db: Queryable, businessId: string): Promise<CampaignStats[]> {
  const r = await db.query(
    `select c.id, c.slug, c.experiment_id,
            coalesce(sum(s.impressions), 0) as impressions, coalesce(sum(s.clicks), 0) as clicks,
            coalesce(sum(s.spend_musd), 0) as spend_musd,
            (select count(*) from demand_events e
              where e.business_id = c.business_id and e.step = 'signup' and e.utm_campaign = c.slug) as signups
       from ad_campaigns c left join ad_spend_daily s on s.ad_campaign_id = c.id
      where c.business_id = $1 and c.status = 'active'
      group by c.id order by c.slug collate "C"`,
    [businessId],
  );
  return r.rows.map((x) => ({
    id: x.id,
    slug: x.slug,
    experiment_id: x.experiment_id,
    impressions: Number(x.impressions),
    clicks: Number(x.clicks),
    spend_musd: Number(x.spend_musd),
    signups: Number(x.signups),
  }));
}

/**
 * The ad variant rules for one experiment's active campaigns. Returns the IDs to pause;
 * the last active campaign of an experiment is never paused.
 */
export function variantCuts(
  campaigns: CampaignStats[],
  ads: {
    ctr_min_impressions: number;
    ctr_cut_below_share_of_best: number;
    cps_min_signups: number;
    cps_cut_above_factor_of_best: number;
  },
): string[] {
  let left = [...campaigns];
  const cut: string[] = [];
  // Click rate rule: pause the one with the lowest rate, if below the share of the best.
  if (left.length > 1 && left.every((c) => c.impressions >= ads.ctr_min_impressions)) {
    const ctr = (c: CampaignStats) => c.clicks / c.impressions;
    const best = Math.max(...left.map(ctr));
    const worst = left.reduce((a, b) => (ctr(b) < ctr(a) ? b : a));
    if (ctr(worst) < ads.ctr_cut_below_share_of_best * best) {
      cut.push(worst.id);
      left = left.filter((c) => c.id !== worst.id);
    }
  }
  // Cost rule: pause each whose spend per signup is above the factor of the best.
  if (left.length > 1 && left.every((c) => c.signups >= ads.cps_min_signups)) {
    const cps = (c: CampaignStats) => c.spend_musd / c.signups;
    const best = Math.min(...left.map(cps));
    const over = left
      .filter((c) => cps(c) > ads.cps_cut_above_factor_of_best * best)
      .sort((a, b) => cps(b) - cps(a));
    for (const c of over) {
      if (left.length <= 1) break;
      cut.push(c.id);
      left = left.filter((x) => x.id !== c.id);
    }
  }
  return cut;
}

/** The consecutive sync failures per business, from the newest ads:hourly run. */
async function previousFailures(db: Queryable): Promise<Record<string, number>> {
  const r = await db.query(
    `select detail from job_runs where job = 'ads:hourly' and ended_at is not null and ok
      order by started_at desc limit 1`,
  );
  try {
    return (JSON.parse(r.rows[0]?.detail ?? '{}').sync_failures ?? {}) as Record<string, number>;
  } catch {
    return {};
  }
}

// ads:hourly: minute 20 of every hour.
registerJob('ads:hourly', {
  schedule: '20 * * * *',
  async run(deps) {
    const prior = await previousFailures(deps.db);
    const failures: Record<string, number> = {};
    const paused: string[] = [];
    const businesses = await deps.db.query<{
      id: string;
      slug: string;
      ad_budget_monthly_musd: number;
    }>(
      `select distinct b.id, b.slug, b.ad_budget_monthly_musd from businesses b
         join ad_campaigns c on c.business_id = b.id and c.status = 'active' order by b.slug`,
    );
    for (const b of businesses.rows) {
      const ads = deps.config.ads(b.slug);
      if (!ads) continue;
      // 1. Sync.
      let monthSpend: number;
      try {
        monthSpend = (
          await publisherOf(deps).post<{ month_spend_musd: number }>('/v1/ads/sync', {
            business: b.slug,
          })
        ).month_spend_musd;
      } catch (e) {
        failures[b.slug] = (prior[b.slug] ?? 0) + 1;
        if (failures[b.slug] === SYNC_FAILURES_TO_NOTIFY)
          await insertNotification(deps.db, {
            businessId: b.id,
            kind: 'ads_sync_failed',
            body: `Ad stats for ${b.slug} failed to sync ${SYNC_FAILURES_TO_NOTIFY} times in a row: ${(e as Error).message}`,
          });
        continue;
      }
      // 2. Budget share.
      const budget = Number(b.ad_budget_monthly_musd);
      const active = await activeStats(deps.db, b.id);
      if (monthSpend >= ads.pause_at_budget_share * budget) {
        for (const c of active) {
          await pauseCampaign(deps, b.slug, c.id, 'budget share reached');
          paused.push(c.id);
        }
        if (active.length)
          await insertNotification(deps.db, {
            businessId: b.id,
            kind: 'ads_paused_budget',
            body: `Paused ${active.length} ad campaigns for ${b.slug}: this month's spend $${(monthSpend / 1_000_000).toFixed(2)} reached ${Math.round(ads.pause_at_budget_share * 100)}% of the $${(budget / 1_000_000).toFixed(2)} budget.`,
          });
      } else {
        // 3. Variant rules, per experiment.
        const byExperiment = new Map<string, CampaignStats[]>();
        for (const c of active)
          if (c.experiment_id)
            byExperiment.set(c.experiment_id, [...(byExperiment.get(c.experiment_id) ?? []), c]);
        for (const group of byExperiment.values())
          for (const id of variantCuts(group, ads)) {
            await pauseCampaign(deps, b.slug, id, 'variant rule');
            paused.push(id);
          }
      }
      // 4. Ledger rows for each campaign day before today.
      await deps.db.query(
        `insert into ledger_entries (business_id, category, amount_musd, occurred_on, source, external_ref)
         select c.business_id, 'ad_spend', s.spend_musd, s.day, 'reddit_ads', c.id || ':' || s.day::text
           from ad_spend_daily s join ad_campaigns c on c.id = s.ad_campaign_id
          where c.business_id = $1 and s.day < $2::date and s.spend_musd > 0
         on conflict (source, external_ref) do nothing`,
        [b.id, toDay(deps.clock())],
      );
    }
    return { sync_failures: failures, paused };
  },
});
