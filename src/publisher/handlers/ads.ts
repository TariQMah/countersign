import { existsSync } from 'node:fs';
import { PlatformError } from '../../errors.js';
import { readArtifact } from '../../review/artifacts.js';
import type { AdPlatform } from '../ads/port.js';
import { registerHandler } from '../registry.js';
import type { HandlerContext } from '../types.js';

/** What the ads handlers need from the publisher's extras. */
export interface AdsExtras {
  /** One platform for every business (tests). */
  ads?: AdPlatform;
  /** The platform for one business (the publisher service: its own account ID). */
  adsFor?: (business: string) => AdPlatform;
  /** True when the three REDDIT_ADS_* values are set in the publisher's environment. */
  adsConfigured?: boolean;
}

export interface AdVariant {
  headline: string;
  body: string;
  image: string;
  landing_url: string;
  campaign_slug: string;
  daily_budget_musd: number;
  start_date: string;
  end_date: string;
}

const DAY = 86_400_000;
const toDay = (d: Date) => d.toISOString().slice(0, 10);
const dayMs = (s: string) => Date.parse(`${s}T00:00:00Z`);

/** Days from `from` through `to`, inclusive; 0 when `to` is before `from`. */
export function daysInclusive(from: string, to: string): number {
  const n = Math.floor((dayMs(to) - dayMs(from)) / DAY) + 1;
  return n > 0 ? n : 0;
}

/** The last day of the UTC month of `today`. */
export function monthEnd(today: string): string {
  const d = new Date(dayMs(today));
  return toDay(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
}

const minDay = (a: string, b: string) => (a < b ? a : b);
const maxDay = (a: string, b: string) => (a > b ? a : b);

/**
 * The ad budget rule: S + C + N <= B, where S is this month's spend, C the rest of the
 * month for active campaigns, and N the new campaign's days inside the month. A budget of 0
 * refuses every campaign.
 */
export function budgetAllows(o: {
  budgetMusd: number;
  monthSpendMusd: number;
  today: string;
  active: { dailyBudgetMusd: number; endDate: string }[];
  next: { dailyBudgetMusd: number; startDate: string; endDate: string };
}): { allowed: boolean; s: number; c: number; n: number } {
  const end = monthEnd(o.today);
  const c = o.active.reduce(
    (sum, a) => sum + a.dailyBudgetMusd * daysInclusive(o.today, minDay(a.endDate, end)),
    0,
  );
  const start = maxDay(o.next.startDate, o.today);
  const n = o.next.dailyBudgetMusd * daysInclusive(start, minDay(o.next.endDate, end));
  const s = o.monthSpendMusd;
  return { allowed: o.budgetMusd > 0 && s + c + n <= o.budgetMusd, s, c, n };
}

export function adsExtras(ctx: HandlerContext): AdsExtras {
  return (ctx.deps.extras ?? {}) as AdsExtras;
}

export function platformOf(ctx: HandlerContext): AdPlatform {
  const x = adsExtras(ctx);
  const ads = x.adsFor ? x.adsFor(ctx.business.slug) : x.ads;
  if (!ads) throw new PlatformError('not_configured', 'no ad platform is configured');
  return ads;
}

function variantOf(ctx: HandlerContext): AdVariant {
  if (!ctx.artifact) throw new PlatformError('wrong_artifact', 'no artifact');
  return JSON.parse(readArtifact(ctx.deps.dataDir, ctx.artifact).content) as AdVariant;
}

export function imagePath(ctx: HandlerContext, image: string): string {
  return ctx.deps.config.path('businesses', ctx.business.slug, 'ad_images', image);
}

/** This month's spend for a business from ad_spend_daily. */
export async function monthSpend(
  db: HandlerContext['db'],
  businessId: string,
  today: string,
): Promise<number> {
  const r = await db.query(
    `select coalesce(sum(s.spend_musd), 0) as n from ad_spend_daily s
       join ad_campaigns c on c.id = s.ad_campaign_id
      where c.business_id = $1 and s.day >= $2::date and s.day <= $3::date`,
    [businessId, `${today.slice(0, 7)}-01`, monthEnd(today)],
  );
  return Number(r.rows[0].n);
}

// ad_campaign_create.
registerHandler('ad_campaign_create', {
  async preChecks(ctx) {
    const ads = ctx.deps.config.ads(ctx.business.slug);
    if (!ads || !adsExtras(ctx).adsConfigured || !(adsExtras(ctx).ads || adsExtras(ctx).adsFor))
      return { refuse: 'not_configured' };
    if (ctx.business.stop_review_open) return { refuse: 'business_stop_review' };
    if (ctx.artifact?.kind !== 'ad_variant') return { refuse: 'wrong_artifact' };
    const v = variantOf(ctx);
    const today = toDay(ctx.deps.clock());
    const days = daysInclusive(v.start_date, v.end_date);
    if (v.start_date < today || days < 1 || days > ads.max_campaign_days)
      return { refuse: 'bad_schedule' };
    const active = await ctx.db.query(
      `select daily_budget_musd, end_date::text as end_date from ad_campaigns
        where business_id = $1 and status = 'active'`,
      [ctx.business.id],
    );
    if (active.rows.length >= ads.max_active_campaigns) return { refuse: 'too_many_active' };
    const rule = budgetAllows({
      budgetMusd: Number(ctx.business.ad_budget_monthly_musd),
      monthSpendMusd: await monthSpend(ctx.db, ctx.business.id, today),
      today,
      active: active.rows.map((r) => ({
        dailyBudgetMusd: Number(r.daily_budget_musd),
        endDate: r.end_date,
      })),
      next: { dailyBudgetMusd: v.daily_budget_musd, startDate: v.start_date, endDate: v.end_date },
    });
    if (!rule.allowed) return { refuse: 'ad_budget_exceeded' };
    let url: URL;
    try {
      url = new URL(v.landing_url);
    } catch {
      return { refuse: 'bad_landing_url' };
    }
    const allowed = ctx.deps.config.business(ctx.business.slug).allowed_domains;
    if (
      !allowed.includes(url.hostname) ||
      url.searchParams.get('utm_source') !== 'reddit_ads' ||
      url.searchParams.get('utm_campaign') !== v.campaign_slug
    )
      return { refuse: 'bad_landing_url' };
    if (!v.image || v.image.includes('/') || !existsSync(imagePath(ctx, v.image)))
      return { refuse: 'missing_image' };
    return {};
  },
  async execute(ctx) {
    const ads = ctx.deps.config.ads(ctx.business.slug)!;
    const v = variantOf(ctx);
    const { externalId } = await platformOf(ctx).createCampaign({
      name: v.campaign_slug,
      dailyBudgetMusd: v.daily_budget_musd,
      startDate: v.start_date,
      endDate: v.end_date,
      headline: v.headline,
      body: v.body,
      imagePath: imagePath(ctx, v.image),
      landingUrl: v.landing_url,
      targeting: ads.targeting,
    });
    const experimentId = ctx.req.payload.experiment_id
      ? String(ctx.req.payload.experiment_id)
      : null;
    const r = await ctx.db.query(
      `insert into ad_campaigns (business_id, platform, external_id, slug, name, daily_budget_musd,
         start_date, end_date, status, variant_artifact_id, experiment_id)
       values ($1, 'reddit_ads', $2, $3, $4, $5, $6, $7, 'active', $8, $9) returning id`,
      [
        ctx.business.id,
        externalId,
        v.campaign_slug,
        v.headline,
        v.daily_budget_musd,
        v.start_date,
        v.end_date,
        ctx.artifact!.id,
        experimentId,
      ],
    );
    return { ad_campaign_id: r.rows[0].id, external_id: externalId };
  },
  summary: (ctx) => `ad campaign ${ctx.artifact?.summary ?? ''}`.trim(),
});

// ad_campaign_pause. Also requested by the system (ads:hourly, experiments:check).
registerHandler('ad_campaign_pause', {
  async preChecks(ctx) {
    const r = await ctx.db.query(
      'select 1 from ad_campaigns where id::text = $1 and business_id = $2',
      [String(ctx.req.payload.ad_campaign_id ?? ''), ctx.business.id],
    );
    return r.rows.length ? {} : { refuse: 'unknown_campaign' };
  },
  async execute(ctx) {
    const c = (
      await ctx.db.query('select * from ad_campaigns where id = $1', [
        String(ctx.req.payload.ad_campaign_id),
      ])
    ).rows[0];
    if (c.status !== 'active') return { ad_campaign_id: c.id, status: c.status };
    await platformOf(ctx).pauseCampaign(c.external_id);
    await ctx.db.query(`update ad_campaigns set status = 'paused' where id = $1`, [c.id]);
    return { ad_campaign_id: c.id, status: 'paused' };
  },
  summary: (ctx) => `pause ad campaign ${String(ctx.req.payload.ad_campaign_id ?? '').slice(0, 8)}`,
});

// ad_budget_raise: always tier 2 (tiers.yaml always_owner).
registerHandler('ad_budget_raise', {
  async preChecks(ctx) {
    if (ctx.business.stop_review_open) return { refuse: 'business_stop_review' };
    const next = Number(ctx.req.payload.new_budget_musd);
    if (!Number.isInteger(next) || next <= Number(ctx.business.ad_budget_monthly_musd))
      return { refuse: 'not_a_raise' };
    return {};
  },
  async execute(ctx) {
    const next = Number(ctx.req.payload.new_budget_musd);
    await ctx.db.query('update businesses set ad_budget_monthly_musd = $2 where id = $1', [
      ctx.business.id,
      next,
    ]);
    return { ad_budget_monthly_musd: next };
  },
  summary: (ctx) =>
    `raise the monthly ad budget to $${(Number(ctx.req.payload.new_budget_musd) / 1_000_000).toFixed(2)}`,
});
