import { getBusiness } from '../../db/entities.js';
import type { Queryable } from '../../db/pool.js';
import { PlatformError } from '../../errors.js';
import { publisherClient, type PublisherClient } from '../../publisher/client.js';
import type { Deps } from '../deps.js';

/** Resolves a full ID or its first 8 characters among pending approvals. */
export async function resolvePendingApproval(db: Queryable, idOrPrefix: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `select id::text as id from approvals where status = 'pending' and (id::text = $1 or id::text like $2) order by created_at`,
    [idOrPrefix, `${idOrPrefix.replace(/[%_\\]/g, '\\$&')}%`],
  );
  const exact = r.rows.find((x) => x.id === idOrPrefix);
  if (exact) return exact.id;
  if (r.rows.length === 1 && idOrPrefix.length >= 8) return r.rows[0].id;
  throw new PlatformError('ambiguous', `ambiguous ${r.rows.map((x) => x.id).join(' ')}`.trim());
}

/** countersign approvals list --business <b>: pending approvals. */
export async function approvalsList(deps: Deps, business: string) {
  const b = await getBusiness(deps.db, business);
  const r = await deps.db.query(
    `select a.id, a.subject_kind, a.summary, a.created_at, p.action_type, p.tier
     from approvals a left join publish_actions p on p.id = a.subject_id and a.subject_kind = 'publish_action'
     where a.business_id = $1 and a.status = 'pending' order by a.created_at`,
    [b.id],
  );
  return { business: b.slug, approvals: r.rows };
}

type DecideDeps = Deps & { publisher?: PublisherClient };

/** countersign approve <id> / deny <id>: the decision goes to the publisher, which holds the credentials. */
export async function decide(
  deps: DecideDeps,
  idOrPrefix: string,
  decision: 'approved' | 'denied',
) {
  const id = await resolvePendingApproval(deps.db, idOrPrefix);
  const client = deps.publisher ?? publisherClient();
  return client.decide(id, decision);
}
