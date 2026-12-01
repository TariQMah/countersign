import { Cron } from 'croner';
import { PlatformError } from '../errors.js';
import { log } from '../log.js';
import { insertNotification } from '../notifier/notify.js';
import { JOBS, type SchedulerDeps } from './jobs.js';
import './all-jobs.js';

/** A job started within this window and not yet ended counts as still running (no overlap). */
const STILL_RUNNING_HOURS = 6;

/**
 * Runs one job: inserts a job_runs row, runs it, completes the row with ok and detail.
 * A job never overlaps with itself. A job that throws notifies job_failed once a day.
 */
export async function runJob(
  deps: SchedulerDeps,
  name: string,
): Promise<{ job: string; ok: boolean; detail: string | null; skipped?: boolean }> {
  const def = JOBS[name];
  if (!def) throw new PlatformError('unknown_job', `no job ${name}`);
  const now = deps.clock();
  const running = await deps.db.query(
    `select 1 from job_runs where job = $1 and ended_at is null and started_at > $2 limit 1`,
    [name, new Date(now.getTime() - STILL_RUNNING_HOURS * 3600_000)],
  );
  if (running.rows.length) return { job: name, ok: true, detail: 'already running', skipped: true };
  const row = await deps.db.query(
    'insert into job_runs (job, started_at) values ($1, $2) returning id',
    [name, now],
  );
  const id: string = row.rows[0].id;
  try {
    const out = await def.run({ ...deps, extras: { ...(deps.extras ?? {}), jobRunId: id } });
    const detail = out === undefined ? null : typeof out === 'string' ? out : JSON.stringify(out);
    await deps.db.query(
      'update job_runs set ended_at = $2, ok = true, detail = coalesce($3, detail) where id = $1',
      [id, deps.clock(), detail],
    );
    return { job: name, ok: true, detail };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 2000);
    await deps.db.query(
      'update job_runs set ended_at = $2, ok = false, detail = $3 where id = $1',
      [id, deps.clock(), msg],
    );
    await insertNotification(deps.db, {
      businessId: null,
      kind: 'job_failed',
      body: `${name} failed: ${msg}`,
      dedupeKey: `job_failed:${name}:${now.toISOString().slice(0, 10)}`,
    });
    log.error({ job: name, err: msg }, 'job failed');
    return { job: name, ok: false, detail: msg };
  }
}

/** The scheduler service: every registered job on its UTC schedule. */
export function startScheduler(deps: SchedulerDeps): Cron[] {
  return Object.entries(JOBS).map(
    ([name, def]) =>
      new Cron(def.schedule, { timezone: 'UTC', protect: true, name }, async () => {
        await runJob(deps, name);
      }),
  );
}
