import { usdToMusd } from '../cli/commands/ceilings.js';
import type { Deps } from '../cli/deps.js';
import { getAgent, getBusiness, getTeam } from '../db/entities.js';
import { PlatformError } from '../errors.js';
import { registerJob } from '../scheduler/jobs.js';

export const LEDGER_CATEGORIES = [
  'revenue',
  'payment_fee',
  'refund',
  'chargeback',
  'ad_spend',
  'model_spend',
  'seat',
  'tool',
] as const;
export type LedgerCategory = (typeof LEDGER_CATEGORIES)[number];

/** countersign ledger add: one row; a duplicate (source, ref) is an error. */
export async function ledgerAdd(
  deps: Deps,
  o: {
    business: string;
    category: string;
    usd: string;
    date: string;
    source: string;
    ref: string;
    team?: string;
    agent?: string;
    ticket?: string;
  },
) {
  if (!(LEDGER_CATEGORIES as readonly string[]).includes(o.category))
    throw new PlatformError(
      'bad_category',
      `category must be one of ${LEDGER_CATEGORIES.join(', ')}`,
    );
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date))
    throw new PlatformError('bad_date', 'date must look like 2026-12-01');
  const b = await getBusiness(deps.db, o.business);
  const team = o.team ? await getTeam(deps.db, b.id, o.team) : null;
  const agent = o.agent ? await getAgent(deps.db, b.id, o.agent) : null;
  const r = await deps.db.query(
    `insert into ledger_entries (business_id, team_id, agent_id, ticket_id, category, amount_musd, occurred_on, source, external_ref)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (source, external_ref) do nothing returning id`,
    [
      b.id,
      team?.id ?? agent?.team_id ?? null,
      agent?.id ?? null,
      o.ticket ?? null,
      o.category,
      usdToMusd(o.usd),
      o.date,
      o.source,
      o.ref,
    ],
  );
  if (!r.rows[0])
    throw new PlatformError(
      'duplicate_ref',
      `a ledger entry with source ${o.source} and ref ${o.ref} already exists`,
    );
  return {
    id: r.rows[0].id,
    business: b.slug,
    category: o.category,
    amount_musd: usdToMusd(o.usd),
  };
}

/**
 * ledger:rollup: for the previous UTC day, one model_spend row per business and actor with
 * model spend (source llm_calls, external_ref <business>:<actor>:<date>). Running it again changes nothing.
 */
export async function ledgerRollup(
  deps: Deps,
  day?: string,
): Promise<{ day: string; rows: number }> {
  const now = deps.clock();
  const date =
    day ??
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1))
      .toISOString()
      .slice(0, 10);
  const from = new Date(`${date}T00:00:00Z`);
  const to = new Date(from.getTime() + 86_400_000);
  const spend = await deps.db.query<{
    business_id: string;
    slug: string;
    actor: string;
    musd: number;
  }>(
    `select c.business_id, b.slug, c.actor, sum(c.cost_musd)::bigint as musd from llm_calls c join businesses b on b.id = c.business_id
     where c.created_at >= $1 and c.created_at < $2 group by c.business_id, b.slug, c.actor having sum(c.cost_musd) > 0`,
    [from, to],
  );
  let rows = 0;
  for (const s of spend.rows) {
    const agent = await deps.db.query(
      'select id, team_id from agents where business_id = $1 and slug = $2',
      [s.business_id, s.actor],
    );
    const r = await deps.db.query(
      `insert into ledger_entries (business_id, team_id, agent_id, category, amount_musd, occurred_on, source, external_ref)
       values ($1, $2, $3, 'model_spend', $4, $5, 'llm_calls', $6) on conflict (source, external_ref) do nothing returning id`,
      [
        s.business_id,
        agent.rows[0]?.team_id ?? null,
        agent.rows[0]?.id ?? null,
        s.musd,
        date,
        `${s.slug}:${s.actor}:${date}`,
      ],
    );
    rows += r.rows.length;
  }
  return { day: date, rows };
}

registerJob('ledger:rollup', { schedule: '10 0 * * *', run: (deps) => ledgerRollup(deps) });
