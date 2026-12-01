import { createHash } from 'node:crypto';
import type { Deps } from '../cli/deps.js';
import { getBusiness } from '../db/entities.js';
import { withTx } from '../db/pool.js';
import { PlatformError } from '../errors.js';
import { usdToMusd } from '../cli/commands/ceilings.js';
import { registerJob, type SchedulerDeps } from '../scheduler/jobs.js';
import { D1Client } from './d1.js';

const BATCH = 1000;
export const INGEST_JOB = 'ingest:d1';

interface D1Event {
  id: number;
  name: string;
  email_hash: string | null;
  value: string | null;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_content: string;
  created_at: string;
}

/** Lowercase hex SHA-256 of the trimmed, lowercased address. */
export function hashEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

/** The cursor of each business: from the detail of the newest successful ingest run. */
async function lastCursors(deps: SchedulerDeps): Promise<Record<string, number>> {
  const r = await deps.db.query(
    `select detail from job_runs where job = $1 and ok = true and detail is not null order by started_at desc limit 1`,
    [INGEST_JOB],
  );
  try {
    return (JSON.parse(r.rows[0]?.detail ?? '{}').cursors ?? {}) as Record<string, number>;
  } catch {
    return {};
  }
}

/** new D1 events become demand_events (signup, pricing_answer) and web_events_daily counts. */
export async function ingestD1(deps: SchedulerDeps): Promise<{ cursors: Record<string, number> }> {
  const cursors = await lastCursors(deps);
  const jobRunId = deps.extras?.jobRunId as string | undefined;
  for (const slug of deps.config.businesses()) {
    const cfg = deps.config.business(slug);
    if (!cfg.d1_database_id) continue;
    const biz = await deps.db.query('select id from businesses where slug = $1', [slug]);
    if (!biz.rows[0]) continue;
    const businessId: string = biz.rows[0].id;
    if (!deps.cloudflare?.token)
      throw new PlatformError('not_configured', 'CLOUDFLARE_API_TOKEN is not set');
    const d1 = new D1Client({ ...deps.cloudflare, databaseId: cfg.d1_database_id });
    for (;;) {
      const from = cursors[slug] ?? 0;
      const rows = await d1.query<D1Event>(
        `select id, name, email_hash, value, utm_source, utm_medium, utm_campaign, utm_content, created_at
         from events where id > ? order by id limit ${BATCH}`,
        [from],
      );
      if (!rows.length) break;
      const next = rows[rows.length - 1].id;
      await withTx(deps.db, async (c) => {
        for (const e of rows) {
          if (e.name === 'signup' || e.name === 'pricing_answer') {
            await c.query(
              `insert into demand_events (business_id, step, email_hash, utm_source, utm_medium, utm_campaign, utm_content, occurred_at, external_ref)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (external_ref) do nothing`,
              [
                businessId,
                e.name,
                e.email_hash ?? '',
                e.utm_source ?? '',
                e.utm_medium ?? '',
                e.utm_campaign ?? '',
                e.utm_content ?? '',
                e.created_at,
                `d1:${slug}:${e.id}`,
              ],
            );
          } else if (
            e.name === 'page_view' ||
            e.name === 'deposit_click' ||
            e.name === 'unsubscribe'
          ) {
            await c.query(
              `insert into web_events_daily (business_id, day, name, utm_source, utm_campaign, utm_content, count)
               values ($1, $2::timestamptz::date, $3, $4, $5, $6, 1)
               on conflict (business_id, day, name, utm_source, utm_campaign, utm_content) do update set count = web_events_daily.count + 1`,
              [
                businessId,
                e.created_at,
                e.name,
                e.utm_source ?? '',
                e.utm_campaign ?? '',
                e.utm_content ?? '',
              ],
            );
          }
        }
        cursors[slug] = next;
        if (jobRunId)
          await c.query('update job_runs set detail = $2 where id = $1', [
            jobRunId,
            JSON.stringify({ cursors }),
          ]);
      });
      if (rows.length < BATCH) break;
    }
  }
  return { cursors };
}

registerJob(INGEST_JOB, { schedule: '5 * * * *', run: ingestD1 });

/** countersign demand record: a manual deposit (or other step); the address is hashed, never stored. */
export async function demandRecord(
  deps: Deps,
  o: { business: string; step: string; email: string; amountUsd?: string; ref: string },
) {
  if (!['signup', 'pricing_answer', 'deposit'].includes(o.step))
    throw new PlatformError('bad_step', 'step must be signup, pricing_answer or deposit');
  const b = await getBusiness(deps.db, o.business);
  const r = await deps.db.query(
    `insert into demand_events (business_id, step, email_hash, amount_musd, occurred_at, external_ref)
     values ($1, $2, $3, $4, $5, $6) on conflict (external_ref) do nothing returning id`,
    [
      b.id,
      o.step,
      hashEmail(o.email),
      o.amountUsd !== undefined ? usdToMusd(o.amountUsd) : null,
      deps.clock(),
      `manual:${o.ref}`,
    ],
  );
  if (!r.rows[0])
    throw new PlatformError(
      'duplicate_ref',
      `a demand event with ref manual:${o.ref} already exists`,
    );
  return { id: r.rows[0].id, business: b.slug, step: o.step, external_ref: `manual:${o.ref}` };
}
