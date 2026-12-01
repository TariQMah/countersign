import type { Deps } from '../cli/deps.js';
import { getBusiness, resolveId } from '../db/entities.js';
import type { Queryable } from '../db/pool.js';
import { PlatformError } from '../errors.js';
import { readEvalTasks } from './evaltask.js';

export const EVAL_LIMIT = 500;
export const SAFETY_TAG = 'safety';

export interface EvalRow {
  id: string;
  business_id: string | null;
  ticket_type: string;
  input: { call: string; vars: Record<string, unknown>; compare_keys?: string[] };
  expected: unknown;
  tags: string[];
  source: 'hand_labelled' | 'shadow' | 'audited';
}

/**
 * Inserts one eval task and keeps at most 500 per ticket type and business: past the limit, the
 * oldest task that is not hand_labelled and has no safety tag is deleted.
 */
export async function addEvalTask(
  db: Queryable,
  t: Omit<EvalRow, 'id' | 'tags'> & { tags?: string[] },
): Promise<string> {
  const r = await db.query<{ id: string }>(
    `insert into eval_tasks (business_id, ticket_type, input, expected, tags, source)
     values ($1, $2, $3::jsonb, $4::jsonb, $5, $6) returning id`,
    [
      t.business_id,
      t.ticket_type,
      JSON.stringify(t.input),
      t.expected === undefined ? null : JSON.stringify(t.expected),
      t.tags ?? [],
      t.source,
    ],
  );
  const n = (
    await db.query<{ n: number }>(
      `select count(*)::int as n from eval_tasks
        where business_id is not distinct from $1 and ticket_type = $2`,
      [t.business_id, t.ticket_type],
    )
  ).rows[0].n;
  if (n > EVAL_LIMIT)
    await db.query(
      `delete from eval_tasks where id in (
         select id from eval_tasks
          where business_id is not distinct from $1 and ticket_type = $2
            and source <> 'hand_labelled' and not ($3 = any(tags))
          order by created_at, id limit $4)`,
      [t.business_id, t.ticket_type, SAFETY_TAG, n - EVAL_LIMIT],
    );
  return r.rows[0].id;
}

/** countersign evals import: the eval task format, source hand_labelled. */
export async function evalsImport(deps: Deps, o: { business: string; file: string }) {
  const b = await getBusiness(deps.db, o.business);
  const tasks = readEvalTasks(o.file);
  for (const t of tasks)
    await addEvalTask(deps.db, {
      business_id: b.id,
      ticket_type: t.ticket_type,
      input: { call: t.call, vars: t.vars, compare_keys: t.compare_keys },
      expected: t.expected,
      tags: t.tags,
      source: 'hand_labelled',
    });
  return { imported: tasks.length };
}

/** countersign evals list. */
export async function evalsList(deps: Deps, o: { business: string; ticketType: string }) {
  const b = await getBusiness(deps.db, o.business);
  return (
    await deps.db.query(
      `select id, input->>'call' as call, tags, source, created_at from eval_tasks
        where (business_id = $1 or business_id is null) and ticket_type = $2
        order by created_at, id`,
      [b.id, o.ticketType],
    )
  ).rows;
}

/** countersign evals tag. */
export async function evalsTag(deps: Deps, idOrPrefix: string, tag: string) {
  if (!/^[a-z0-9_-]{1,40}$/.test(tag)) throw new PlatformError('bad_args', 'a tag is [a-z0-9_-]');
  const id = await resolveId(deps.db, 'eval_tasks', 'id', idOrPrefix);
  const r = await deps.db.query(
    `update eval_tasks set tags = case when $2 = any(tags) then tags else array_append(tags, $2) end
      where id = $1 returning id, tags`,
    [id, tag],
  );
  return r.rows[0];
}

/** The newest N eval tasks of a type (this business's and shared templates), newest first. */
export async function newestEvals(
  db: Queryable,
  businessId: string,
  ticketType: string,
  call: string,
  n: number,
): Promise<EvalRow[]> {
  return (
    await db.query<EvalRow>(
      `select * from eval_tasks
        where (business_id = $1 or business_id is null) and ticket_type = $2 and input->>'call' = $3
        order by created_at desc, id desc limit $4`,
      [businessId, ticketType, call, n],
    )
  ).rows;
}
