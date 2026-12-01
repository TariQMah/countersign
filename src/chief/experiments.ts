import { z } from 'zod';
import type { Deps } from '../cli/deps.js';
import { getBusiness, resolveId } from '../db/entities.js';
import type { Queryable } from '../db/pool.js';
import { PlatformError } from '../errors.js';
import { insertNotification } from '../notifier/notify.js';
import { registerJob } from '../scheduler/jobs.js';
import { id8, usdToMusd } from './instruction.js';

export const stopRuleSchema = z
  .object({
    metric: z.enum(['signups', 'spend_musd', 'ctr', 'cost_per_signup_musd']),
    op: z.enum(['<', '<=', '>', '>=']),
    value: z.number(),
    min_sample: z.number().min(0),
    sample: z.enum(['impressions', 'clicks', 'signups', 'days']),
    utm_campaign: z.string(),
  })
  .strict();
export type StopRule = z.infer<typeof stopRuleSchema>;

function parseRule(json: string | unknown): StopRule {
  let v: unknown = json;
  if (typeof json === 'string') {
    try {
      v = JSON.parse(json);
    } catch {
      throw new PlatformError('bad_stop_rule', '--stop-rule is not valid JSON');
    }
  }
  const r = stopRuleSchema.safeParse(v);
  if (!r.success)
    throw new PlatformError(
      'bad_stop_rule',
      r.error.issues.map((i) => `${i.path.join('.') || '(rule)'}: ${i.message}`).join('; '),
    );
  return r.data;
}

const RETURNING = `returning id, business_id, ticket_id, hypothesis, metric, budget_musd, stop_rule,
  status, result, restart_reason, started_at, ended_at`;

/** countersign experiment start. */
export async function experimentStart(
  deps: Deps,
  o: {
    business: string;
    hypothesis: string;
    metric: string;
    budgetUsd: string | number;
    stopRule: string | unknown;
    ticket?: string;
  },
) {
  const b = await getBusiness(deps.db, o.business);
  const budget = Number(o.budgetUsd);
  if (!Number.isFinite(budget) || budget < 0)
    throw new PlatformError('bad_args', '--budget-usd must be a number, 0 or more');
  if (!o.hypothesis.trim() || !o.metric.trim())
    throw new PlatformError('bad_args', '--hypothesis and --metric must not be empty');
  const rule = parseRule(o.stopRule);
  const r = await deps.db.query(
    `insert into experiments (business_id, ticket_id, hypothesis, metric, budget_musd, stop_rule, status, started_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, 'running', $7) ${RETURNING}`,
    [
      b.id,
      o.ticket ?? null,
      o.hypothesis,
      o.metric,
      usdToMusd(budget),
      JSON.stringify(rule),
      deps.clock(),
    ],
  );
  return r.rows[0];
}

/** countersign experiment complete. */
export async function experimentComplete(deps: Deps, idOrPrefix: string, result: string) {
  if (!result?.trim()) throw new PlatformError('bad_args', '--result must not be empty');
  const id = await resolveId(deps.db, 'experiments', 'id', idOrPrefix);
  const r = await deps.db.query(
    `update experiments set status = 'completed', result = $2, ended_at = $3
      where id = $1 and status = 'running' ${RETURNING}`,
    [id, result.trim(), deps.clock()],
  );
  if (!r.rows[0]) throw new PlatformError('not_running', `experiment ${id8(id)} is not running`);
  return r.rows[0];
}

/** countersign experiment restart: only a stopped row, and only with a reason. */
export async function experimentRestart(
  deps: Deps,
  idOrPrefix: string,
  reason: string | undefined,
) {
  if (!reason?.trim()) throw new PlatformError('reason_required', '--reason is required');
  const id = await resolveId(deps.db, 'experiments', 'id', idOrPrefix);
  const old = (await deps.db.query('select * from experiments where id = $1', [id])).rows[0];
  if (old.status !== 'stopped')
    throw new PlatformError('not_stopped', `experiment ${id8(id)} is ${old.status}, not stopped`);
  const r = await deps.db.query(
    `insert into experiments (business_id, ticket_id, hypothesis, metric, budget_musd, stop_rule, status,
       restart_reason, started_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, 'running', $7, $8) ${RETURNING}`,
    [
      old.business_id,
      old.ticket_id,
      old.hypothesis,
      old.metric,
      old.budget_musd,
      JSON.stringify(old.stop_rule),
      reason.trim(),
      deps.clock(),
    ],
  );
  return r.rows[0];
}

export interface ExperimentNumbers {
  signups: number;
  spend_musd: number;
  impressions: number;
  clicks: number;
  days: number;
  ctr: number | null;
  cost_per_signup_musd: number | null;
}

/** The numbers of a running experiment since started_at. */
export async function experimentNumbers(
  db: Queryable,
  now: Date,
  e: { id: string; business_id: string; started_at: Date; stop_rule: StopRule },
): Promise<ExperimentNumbers> {
  // An experiment with no linked ad campaign has no ad spend.
  const hasAds = (await db.query(`select to_regclass('platform.ad_campaigns') is not null as ok`))
    .rows[0].ok;
  let slugs: string[] = [];
  let spend = { spend_musd: 0, impressions: 0, clicks: 0 };
  if (hasAds) {
    const c = await db.query<{ id: string; slug: string }>(
      'select id, slug from ad_campaigns where experiment_id = $1',
      [e.id],
    );
    slugs = c.rows.map((x) => x.slug);
    if (c.rows.length) {
      const s = await db.query(
        `select coalesce(sum(spend_musd), 0) as spend_musd, coalesce(sum(impressions), 0) as impressions,
                coalesce(sum(clicks), 0) as clicks
           from ad_spend_daily where ad_campaign_id = any($1::uuid[]) and day >= $2::date`,
        [c.rows.map((x) => x.id), e.started_at.toISOString().slice(0, 10)],
      );
      spend = {
        spend_musd: Number(s.rows[0].spend_musd),
        impressions: Number(s.rows[0].impressions),
        clicks: Number(s.rows[0].clicks),
      };
    }
  }
  const campaigns = [e.stop_rule.utm_campaign, ...slugs].filter(Boolean);
  const sg = await db.query(
    `select count(*)::int as n from demand_events
      where business_id = $1 and step = 'signup' and occurred_at >= $2 and utm_campaign = any($3)`,
    [e.business_id, e.started_at, campaigns],
  );
  const signups: number = sg.rows[0].n;
  return {
    signups,
    ...spend,
    days: Math.floor((now.getTime() - e.started_at.getTime()) / 86_400_000),
    ctr: spend.impressions > 0 ? spend.clicks / spend.impressions : null,
    cost_per_signup_musd: signups > 0 ? spend.spend_musd / signups : null,
  };
}

const compare = (a: number, op: StopRule['op'], b: number) =>
  op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;

/** Whether the experiment stops, and the result text stating the numbers. */
export function stopDecision(
  rule: StopRule,
  budgetMusd: number,
  n: ExperimentNumbers,
): { stop: boolean; result: string } {
  const value = n[rule.metric];
  const sample = n[rule.sample];
  const ruleHit =
    value !== null && sample >= rule.min_sample && compare(value, rule.op, rule.value);
  const budgetHit = budgetMusd > 0 ? n.spend_musd >= budgetMusd : n.spend_musd > 0;
  const usd = (m: number) => `$${(m / 1_000_000).toFixed(2)}`;
  const facts = `signups ${n.signups}, spend ${usd(n.spend_musd)} of ${usd(budgetMusd)}, impressions ${n.impressions}, clicks ${n.clicks}, days ${n.days}`;
  if (ruleHit)
    return {
      stop: true,
      result: `Stopped by rule: ${rule.metric} ${value} ${rule.op} ${rule.value} with ${rule.sample} ${sample} (at least ${rule.min_sample}). ${facts}.`,
    };
  if (budgetHit) return { stop: true, result: `Stopped: the budget is spent. ${facts}.` };
  return { stop: false, result: facts };
}

// experiments:check: every hour at minute 30.
registerJob('experiments:check', {
  schedule: '30 * * * *',
  async run(deps) {
    const now = deps.clock();
    const running = await deps.db.query(
      `select * from experiments where status = 'running' order by started_at, id`,
    );
    const stopped: string[] = [];
    for (const e of running.rows) {
      const rule = stopRuleSchema.parse(e.stop_rule);
      const n = await experimentNumbers(deps.db, now, { ...e, stop_rule: rule });
      const d = stopDecision(rule, Number(e.budget_musd), n);
      if (!d.stop) continue;
      const u = await deps.db.query(
        `update experiments set status = 'stopped', ended_at = $2, result = $3
          where id = $1 and status = 'running' returning id`,
        [e.id, now, d.result],
      );
      if (!u.rows.length) continue;
      stopped.push(e.id);
      await insertNotification(deps.db, {
        businessId: e.business_id,
        kind: 'experiment_stopped',
        body: `Experiment ${id8(e.id)} stopped: ${e.hypothesis}\n${d.result}`,
        dedupeKey: `experiment_stopped:${e.id}`,
      });
      // its active ad campaigns are paused, as the system.
      const linked = await deps.db.query<{ id: string; slug: string }>(
        `select c.id, b.slug from ad_campaigns c join businesses b on b.id = c.business_id
          where c.experiment_id = $1 and c.status = 'active' order by c.id`,
        [e.id],
      );
      if (linked.rows.length) {
        const { pauseCampaign } = await import('../scheduler/ads.js');
        for (const c of linked.rows)
          await pauseCampaign(deps, c.slug, c.id, `experiment ${id8(e.id)} stopped`);
      }
    }
    return { checked: running.rows.length, stopped };
  },
});
