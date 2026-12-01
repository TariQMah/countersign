import type { Deps } from '../cli/deps.js';
import { getBusiness } from '../db/entities.js';
import { PlatformError } from '../errors.js';
import { LEDGER_CATEGORIES } from './ledger.js';

/** The Monday (UTC) and the following Monday of an ISO week written 2026-W49. */
export function isoWeekRange(week: string): { from: Date; to: Date } {
  const m = /^(\d{4})-W(\d{2})$/.exec(week);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 53)
    throw new PlatformError('bad_week', 'week must look like 2026-W49');
  const year = Number(m[1]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const dow = jan4.getUTCDay() || 7;
  const from = new Date(jan4.getTime() + (1 - dow + (Number(m[2]) - 1) * 7) * 86_400_000);
  return { from, to: new Date(from.getTime() + 7 * 86_400_000) };
}

/** The ISO week (2026-W49) that contains a date. */
export function isoWeekOf(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export interface Pnl {
  business: string;
  week: string;
  revenue: number;
  costs: Record<Exclude<(typeof LEDGER_CATEGORIES)[number], 'revenue'>, number>;
  contribution_margin: number;
  demand: { signup: number; pricing_answer: number; deposit: number };
  demand_by_source: { utm_source: string; signup: number }[];
  cost_per_signup: number | 'no result yet';
  by_agent: { agent: string; model_spend: number; tickets_done: number }[];
}

/** countersign pnl: the weekly profit and loss of one business, in micro-dollars. */
export async function pnl(deps: Deps, business: string, week: string): Promise<Pnl> {
  const b = await getBusiness(deps.db, business);
  const { from, to } = isoWeekRange(week);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const sums = await deps.db.query<{ category: string; musd: number }>(
    `select category, sum(amount_musd)::bigint as musd from ledger_entries
     where business_id = $1 and occurred_on >= $2 and occurred_on < $3 group by category`,
    [b.id, day(from), day(to)],
  );
  const by = new Map(sums.rows.map((r) => [r.category, Number(r.musd)]));
  const costs = {
    payment_fee: by.get('payment_fee') ?? 0,
    refund: by.get('refund') ?? 0,
    chargeback: by.get('chargeback') ?? 0,
    ad_spend: by.get('ad_spend') ?? 0,
    model_spend: by.get('model_spend') ?? 0,
    seat: by.get('seat') ?? 0,
    tool: by.get('tool') ?? 0,
  };
  const revenue = by.get('revenue') ?? 0;
  const totalCosts = Object.values(costs).reduce((a, v) => a + v, 0);
  const demandRows = await deps.db.query<{ step: string; n: number }>(
    `select step, count(*)::int as n from demand_events where business_id = $1 and occurred_at >= $2 and occurred_at < $3 group by step`,
    [b.id, from, to],
  );
  const demand = { signup: 0, pricing_answer: 0, deposit: 0 };
  for (const r of demandRows.rows) demand[r.step as keyof typeof demand] = r.n;
  const bySource = await deps.db.query<{ utm_source: string; signup: number }>(
    `select utm_source, count(*)::int as signup from demand_events
     where business_id = $1 and step = 'signup' and occurred_at >= $2 and occurred_at < $3
     group by utm_source order by utm_source collate "C"`,
    [b.id, from, to],
  );
  const market = await deps.db.query<{ musd: number }>(
    `select coalesce(sum(l.amount_musd), 0)::bigint as musd from ledger_entries l join teams t on t.id = l.team_id
     where l.business_id = $1 and t.slug = 'market' and l.category = 'model_spend' and l.occurred_on >= $2 and l.occurred_on < $3`,
    [b.id, day(from), day(to)],
  );
  const numerator = costs.ad_spend + Number(market.rows[0].musd);
  const agents = await deps.db.query<{ agent: string; model_spend: number; tickets_done: number }>(
    `select a.slug as agent,
       coalesce((select sum(amount_musd) from ledger_entries l where l.agent_id = a.id and l.category = 'model_spend'
                 and l.occurred_on >= $2 and l.occurred_on < $3), 0)::bigint as model_spend,
       (select count(*) from ticket_meta m where m.agent_id = a.id and m.status = 'done'
                 and m.updated_at >= $4 and m.updated_at < $5)::int as tickets_done
     from agents a where a.business_id = $1 order by a.slug collate "C"`,
    [b.id, day(from), day(to), from, to],
  );
  return {
    business: b.slug,
    week,
    revenue,
    costs,
    contribution_margin: revenue - totalCosts,
    demand,
    demand_by_source: bySource.rows,
    cost_per_signup: demand.signup ? Math.ceil(numerator / demand.signup) : 'no result yet',
    by_agent: agents.rows.map((r) => ({ ...r, model_spend: Number(r.model_spend) })),
  };
}

/** --format text: the same values as an aligned table. */
export function pnlText(p: Pnl): string {
  const usd = (m: number) => `$${(m / 1_000_000).toFixed(2)}`;
  const rows: [string, string][] = [
    ['business', p.business],
    ['week', p.week],
    ['revenue', usd(p.revenue)],
    ...Object.entries(p.costs).map(([k, v]) => [`cost: ${k}`, usd(v)] as [string, string]),
    ['contribution margin', usd(p.contribution_margin)],
    ['signups', String(p.demand.signup)],
    ['pricing answers', String(p.demand.pricing_answer)],
    ['deposits', String(p.demand.deposit)],
    ...p.demand_by_source.map(
      (s) => [`signups from ${s.utm_source || '(none)'}`, String(s.signup)] as [string, string],
    ),
    [
      'cost per signup',
      typeof p.cost_per_signup === 'number' ? usd(p.cost_per_signup) : p.cost_per_signup,
    ],
    ...p.by_agent.map(
      (a) =>
        [
          `agent ${a.agent}`,
          `${usd(a.model_spend)} model spend, ${a.tickets_done} tickets done`,
        ] as [string, string],
    ),
  ];
  const w = Math.max(...rows.map((r) => r[0].length));
  return rows.map(([k, v]) => `${k.padEnd(w)}  ${v}`).join('\n');
}
