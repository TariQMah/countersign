import { existsSync } from 'node:fs';
import type { Deps } from '../../cli/deps.js';
import { getBusiness } from '../../db/entities.js';
import { PlatformError } from '../../errors.js';
import { RunSignal } from '../../harness/escalation.js';
import { createPlatformTicket } from '../../harness/tickets.js';
import { publisherClient } from '../../publisher/client.js';
import type { AdVariant } from '../../publisher/handlers/ads.js';
import { taggedLink } from '../../sites/links.js';
import { registerCallSpec } from '../calls.js';
import { registerWorkflow } from '../index.js';

export const VARIANTS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['variants'],
  properties: {
    variants: {
      type: 'array',
      minItems: 3,
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['headline', 'body'],
        properties: {
          headline: { type: 'string', maxLength: 100 },
          body: { type: 'string', maxLength: 300 },
        },
      },
    },
  },
};
registerCallSpec('ad_variants', 'write', {
  prompt_file: 'ad_variants.md',
  response_schema: VARIANTS_SCHEMA,
  checked: (parsed) => ({
    text: (parsed as Written).variants.flatMap((v) => [v.headline, v.body]).join('\n'),
  }),
});

const CAMPAIGN = /^[a-z0-9-]{1,37}$/; // room for -v<k> inside the 40-character slug
const DAY = 86_400_000;
const toDay = (d: Date) => d.toISOString().slice(0, 10);

export interface AdsParams {
  campaign: string;
  daily_usd: number;
  days: number;
  image: string;
  angle: string;
}

/** countersign ads propose: an ad_variants ticket for growth. */
export async function adsPause(
  deps: Deps & { publisher?: import('../../publisher/client.js').PublisherClient },
  o: { business: string; campaign: string },
) {
  const b = await getBusiness(deps.db, o.business);
  const c = await deps.db.query(
    'select id from ad_campaigns where business_id = $1 and slug = $2',
    [b.id, o.campaign],
  );
  if (!c.rows[0]) throw new PlatformError('unknown_campaign', `no ad campaign ${o.campaign}`);
  const publisher = deps.publisher ?? publisherClient();
  return publisher.publish({
    idempotency_key: `adpause:${c.rows[0].id}`,
    business: b.slug,
    actor: 'owner',
    action_type: 'ad_campaign_pause',
    reversible: true,
    payload: { ad_campaign_id: c.rows[0].id },
  });
}

export async function adsPropose(
  deps: Deps,
  o: {
    business: string;
    campaign: string;
    dailyUsd: string;
    days: string;
    image: string;
    angle?: string;
  },
) {
  const daily = Number(o.dailyUsd);
  const days = Number(o.days);
  if (!CAMPAIGN.test(o.campaign))
    throw new PlatformError('bad_args', '--campaign must match [a-z0-9-]{1,37}');
  if (!Number.isFinite(daily) || daily <= 0)
    throw new PlatformError('bad_args', '--daily-usd must be a number above 0');
  if (!Number.isInteger(days) || days < 1)
    throw new PlatformError('bad_args', '--days must be a whole number, 1 or more');
  if (
    !o.image ||
    o.image.includes('/') ||
    !existsSync(deps.config.path('businesses', o.business, 'ad_images', o.image))
  )
    throw new PlatformError(
      'missing_image',
      `no ${o.image} in config/businesses/${o.business}/ad_images/`,
    );
  await getBusiness(deps.db, o.business);
  const params: AdsParams = {
    campaign: o.campaign,
    daily_usd: daily,
    days,
    image: o.image,
    angle: o.angle ?? '',
  };
  const t = await createPlatformTicket(deps.cp, {
    business: o.business,
    agent: 'growth',
    type: 'ad_variants',
    title: `Ad variants ${o.campaign}`,
    dod: `Three ad variants for ${o.campaign}, reviewed and sent to the publisher`,
    params: params as unknown as Record<string, unknown>,
  });
  return { ticket_id: t.id };
}

interface Written {
  variants: { headline: string; body: string }[];
}

// ad_variants.
registerWorkflow('ad_variants', async (ctx) => {
  const { deps, business, ticket } = ctx.rc;
  const p = ctx.params as unknown as AdsParams;
  const cfg = deps.config.business(business.slug);
  const pains = await deps.db.query(
    `select category, phrase, count from pain_points where business_id = $1
      order by count desc, last_seen desc limit 10`,
    [business.id],
  );
  // 1. write
  const r = await ctx.call({
    call: 'write',
    prompt_file: 'ad_variants.md',
    vars: {
      product_one_liner: cfg.product_one_liner,
      handbook: deps.config.businessFile(business.slug, 'handbook.md') ?? '',
      angle: p.angle || '(none)',
      pain_points: pains.rows.length
        ? pains.rows.map((x) => `- ${x.category}: ${x.phrase} (${x.count})`).join('\n')
        : '(none yet)',
    },
    response_schema: VARIANTS_SCHEMA,
    checked: (parsed) => ({
      text: (parsed as Written).variants.flatMap((v) => [v.headline, v.body]).join('\n'),
    }),
  });
  const written = (r.parsed as Written).variants;

  // 2–4. one artifact per variant, reviewed by L1 and L3
  const start = toDay(new Date(deps.clock().getTime() + DAY));
  const end = toDay(new Date(Date.parse(`${start}T00:00:00Z`) + (p.days - 1) * DAY));
  const dailyMusd = Math.round(p.daily_usd * 1_000_000);
  const kept: { id: string; sha256: string }[] = [];
  for (const [i, w] of written.entries()) {
    const k = i + 1;
    const slug = `${p.campaign}-v${k}`;
    const v: AdVariant = {
      headline: w.headline,
      body: w.body,
      image: p.image,
      landing_url: taggedLink(deps.config, {
        business: business.slug,
        source: 'reddit_ads',
        campaign: slug,
        content: `v${k}`,
      }),
      campaign_slug: slug,
      daily_budget_musd: dailyMusd,
      start_date: start,
      end_date: end,
    };
    const a = await ctx.artifact({
      kind: 'ad_variant',
      content: JSON.stringify(v, null, 2),
      summary: w.headline,
      author_model: r.model,
      author_vendor: r.vendor,
      checked: { text: `${w.headline}\n${w.body}` },
    });
    const l1 = await ctx.review('L1', a, { rubricType: 'ad_variants' });
    if (l1.verdict !== 'pass') continue;
    const l3 = await ctx.review('L3', a, { rubricType: 'ad_variants' });
    if (l3.verdict !== 'pass') continue;
    kept.push({ id: a.id, sha256: a.sha256 });
  }
  if (!kept.length) throw new RunSignal('escalate', 'every ad variant failed review');

  // 5. the experiment
  const budget = dailyMusd * p.days * kept.length;
  const experimentId = await ctx.once('experiment', async () => {
    const e = await deps.db.query(
      `insert into experiments (business_id, ticket_id, hypothesis, metric, budget_musd, stop_rule, status, started_at)
       values ($1, $2, $3, 'cost_per_signup_musd', $4, $5::jsonb, 'running', $6) returning id`,
      [
        business.id,
        ticket.id,
        `Ad test ${p.campaign}`,
        budget,
        JSON.stringify({
          metric: 'spend_musd',
          op: '>=',
          value: budget,
          min_sample: 0,
          sample: 'days',
          utm_campaign: p.campaign,
        }),
        deps.clock(),
      ],
    );
    return e.rows[0].id as string;
  });

  // 6. one publish request per kept variant
  const publisher = deps.publisher ?? publisherClient();
  const results = await ctx.once('publish', async () => {
    const out = [];
    for (const a of kept)
      out.push(
        await publisher.publish({
          idempotency_key: `adcreate:${a.sha256}`,
          business: business.slug,
          actor: 'growth',
          ticket_id: ticket.id,
          action_type: 'ad_campaign_create',
          artifact_id: a.id,
          reversible: true,
          payload: { experiment_id: experimentId },
        }),
      );
    return out;
  });
  const waiting = results.some((x) => x.status === 'awaiting_owner');
  return {
    ticketStatus: waiting ? 'awaiting_owner' : 'done',
    summary: `${kept.length} of 3 variants kept; ${results.map((x) => x.status).join(', ')}`,
  };
});
