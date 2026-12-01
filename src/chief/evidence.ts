import type { Deps } from '../cli/deps.js';
import type { Queryable } from '../db/pool.js';
import { isoWeekOf, isoWeekRange } from '../ledger/pnl.js';

/** The ISO week `n` weeks before the one containing `at` (n = 0 is the current week). */
export function weekBefore(at: Date, n: number): string {
  return isoWeekOf(new Date(at.getTime() - n * 7 * 86_400_000));
}

export interface DemandWeek {
  week: string;
  signup: number;
  pricing_answer: number;
  deposit: number;
}

/** Demand counts for each of the `weeks` full weeks before the current one, oldest first. */
export async function demandWeeks(
  deps: Pick<Deps, 'db' | 'clock'>,
  businessId: string,
  weeks = 4,
): Promise<DemandWeek[]> {
  const out: DemandWeek[] = [];
  for (let n = weeks; n >= 1; n--) {
    const week = weekBefore(deps.clock(), n);
    const { from, to } = isoWeekRange(week);
    const r = await deps.db.query<{ step: string; n: number }>(
      `select step, count(*)::int as n from demand_events
        where business_id = $1 and occurred_at >= $2 and occurred_at < $3 group by step`,
      [businessId, from, to],
    );
    const c = Object.fromEntries(r.rows.map((x) => [x.step, x.n]));
    out.push({
      week,
      signup: c.signup ?? 0,
      pricing_answer: c.pricing_answer ?? 0,
      deposit: c.deposit ?? 0,
    });
  }
  return out;
}

export interface AssumptionRow {
  id: string;
  claim: string;
  status: 'measured' | 'owner_belief' | 'guess';
  evidence_ref: string | null;
}

export async function assumptions(
  db: Queryable,
  businessId: string,
  status?: AssumptionRow['status'],
): Promise<AssumptionRow[]> {
  const r = await db.query<AssumptionRow>(
    `select id, claim, status, evidence_ref from assumptions
      where business_id = $1 and ($2::text is null or status = $2)
      order by created_at, id`,
    [businessId, status ?? null],
  );
  return r.rows;
}

/** The Measured section lines: `- <claim> (evidence: <evidence_ref>)`. */
export async function measuredLines(db: Queryable, businessId: string): Promise<string[]> {
  return (await assumptions(db, businessId, 'measured')).map(
    (a) => `- ${a.claim} (evidence: ${a.evidence_ref})`,
  );
}

export interface ExperimentRow {
  id: string;
  hypothesis: string;
  metric: string;
  budget_musd: number;
  stop_rule: Record<string, unknown>;
  status: string;
  result: string | null;
  started_at: Date;
  ended_at: Date | null;
}

export async function runningExperiments(
  db: Queryable,
  businessId: string,
): Promise<ExperimentRow[]> {
  return (
    await db.query<ExperimentRow>(
      `select id, hypothesis, metric, budget_musd, stop_rule, status, result, started_at, ended_at
         from experiments where business_id = $1 and status = 'running' order by started_at, id`,
      [businessId],
    )
  ).rows;
}

/** Experiments stopped in the last `days` days. */
export async function stoppedExperiments(
  deps: Pick<Deps, 'db' | 'clock'>,
  businessId: string,
  days = 90,
): Promise<ExperimentRow[]> {
  return (
    await deps.db.query<ExperimentRow>(
      `select id, hypothesis, metric, budget_musd, stop_rule, status, result, started_at, ended_at
         from experiments where business_id = $1 and status = 'stopped' and ended_at >= $2
        order by ended_at desc, id`,
      [businessId, new Date(deps.clock().getTime() - days * 86_400_000)],
    )
  ).rows;
}
