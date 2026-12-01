import type { Deps } from '../cli/deps.js';
import { getBusiness, resolveId } from '../db/entities.js';
import { PlatformError } from '../errors.js';
import { hooks } from '../harness/hooks.js';
import { measuredLines, type AssumptionRow } from './evidence.js';

export const ASSUMPTION_STATUSES = ['measured', 'owner_belief', 'guess'] as const;
type Status = (typeof ASSUMPTION_STATUSES)[number];

function checkStatus(status: string, evidence?: string): Status {
  if (!(ASSUMPTION_STATUSES as readonly string[]).includes(status))
    throw new PlatformError('bad_args', `status must be one of ${ASSUMPTION_STATUSES.join(', ')}`);
  if (status === 'measured' && !evidence?.trim())
    throw new PlatformError('evidence_required', 'status measured requires --evidence');
  return status as Status;
}

/** countersign assumption add. */
export async function assumptionAdd(
  deps: Deps,
  o: { business: string; claim: string; status: string; evidence?: string },
): Promise<AssumptionRow> {
  const status = checkStatus(o.status, o.evidence);
  if (!o.claim.trim()) throw new PlatformError('bad_args', '--claim must not be empty');
  const b = await getBusiness(deps.db, o.business);
  const r = await deps.db.query<AssumptionRow>(
    `insert into assumptions (business_id, claim, status, evidence_ref, updated_at)
     values ($1, $2, $3, $4, $5) returning id, claim, status, evidence_ref`,
    [b.id, o.claim.trim(), status, o.evidence?.trim() || null, deps.clock()],
  );
  return r.rows[0];
}

/** countersign assumption set: the same rule as add. */
export async function assumptionSet(
  deps: Deps,
  idOrPrefix: string,
  o: { status: string; evidence?: string },
): Promise<AssumptionRow> {
  const id = await resolveId(deps.db, 'assumptions', 'id', idOrPrefix);
  const current = (await deps.db.query('select evidence_ref from assumptions where id = $1', [id]))
    .rows[0];
  const evidence = o.evidence?.trim() || current.evidence_ref || undefined;
  const status = checkStatus(o.status, evidence);
  const r = await deps.db.query<AssumptionRow>(
    `update assumptions set status = $2, evidence_ref = $3, updated_at = $4 where id = $1
     returning id, claim, status, evidence_ref`,
    [id, status, evidence ?? null, deps.clock()],
  );
  return r.rows[0];
}

/** countersign assumption list. */
export async function assumptionList(deps: Deps, business: string) {
  const b = await getBusiness(deps.db, business);
  return (
    await deps.db.query(
      `select id, claim, status, evidence_ref, updated_at from assumptions
        where business_id = $1 order by created_at, id`,
      [b.id],
    )
  ).rows;
}

// Run step 6: a Measured section directly after facts.md. Other statuses never
// enter a context.
hooks.measured = (deps, businessId) => measuredLines(deps.db, businessId);
