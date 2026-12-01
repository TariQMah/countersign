import type { Config } from '../config/loader.js';
import type { Clock } from '../db/clock.js';
import { getBusiness } from '../db/entities.js';
import type { Queryable } from '../db/pool.js';
import { insertNotification } from '../notifier/notify.js';
import { registerJob, type SchedulerDeps } from '../scheduler/jobs.js';

/** The purposes that count toward audit_tuning_monthly_cap_musd. */
export const CAPPED_PURPOSES = ['audit', 'planted', 'replay', 'optimizer', 'shadow', 'bakeoff'];

const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const nextMonth = (d: Date) =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);

/** Month-to-date cost over the capped purposes. */
export async function cappedSpend(db: Queryable, businessId: string, now: Date): Promise<number> {
  const r = await db.query(
    `select coalesce(sum(cost_musd), 0) as n from llm_calls
      where business_id = $1 and created_at >= $2 and purpose = any($3)`,
    [businessId, monthStart(now), CAPPED_PURPOSES],
  );
  return Number(r.rows[0].n);
}

export async function capReached(
  deps: { db: Queryable; config: Config; clock: Clock },
  business: string,
): Promise<boolean> {
  const b = await getBusiness(deps.db, business);
  const cap = deps.config.business(business).audit_tuning_monthly_cap_musd;
  return (await cappedSpend(deps.db, b.id, deps.clock())) >= cap;
}

/** A job or command that can be deferred: name → what to run with its args. */
type Deferred = (deps: SchedulerDeps, args: Record<string, unknown>) => Promise<unknown>;
export const DEFERRABLE: Record<string, Deferred> = {};
export function registerDeferrable(name: string, fn: Deferred): void {
  DEFERRABLE[name] = fn;
}

/**
 * The check every audit and tuning job and command makes before it starts: if the cap is reached, insert a
 * deferred_jobs row for the first day of next month and report deferred.
 */
export async function deferIfCapped(
  deps: { db: Queryable; config: Config; clock: Clock },
  business: string,
  job: string,
  args: Record<string, unknown>,
): Promise<{ deferred: true; run_after: string } | null> {
  if (!(await capReached(deps, business))) return null;
  const runAfter = nextMonth(deps.clock());
  await deps.db.query(
    `insert into deferred_jobs (job, args, reason, run_after) values ($1, $2::jsonb, 'audit_cap_reached', $3)`,
    [job, JSON.stringify({ ...args, business }), runAfter],
  );
  const b = await getBusiness(deps.db, business);
  await insertNotification(deps.db, {
    businessId: b.id,
    kind: 'audit_cap',
    body: `${job} for ${business} is deferred to ${runAfter}: the audit and tuning cap for this month is reached.`,
    dedupeKey: `audit_cap:${b.id}:${job}:${runAfter}`,
  });
  return { deferred: true, run_after: runAfter };
}

// deferred:run: daily 04:30 UTC, starts each row whose date has come and deletes it.
registerJob('deferred:run', {
  schedule: '30 4 * * *',
  async run(deps) {
    const today = deps.clock().toISOString().slice(0, 10);
    const due = await deps.db.query<{ id: string; job: string; args: Record<string, unknown> }>(
      `select id, job, args from deferred_jobs where run_after <= $1::date order by run_after, id`,
      [today],
    );
    const started: string[] = [];
    for (const row of due.rows) {
      await deps.db.query('delete from deferred_jobs where id = $1', [row.id]);
      const fn = DEFERRABLE[row.job];
      if (!fn) continue;
      await fn(deps, row.args);
      started.push(row.job);
    }
    return { started };
  },
});
