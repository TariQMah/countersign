import { getBusiness } from '../../db/entities.js';
import type { Deps } from '../deps.js';

/**
 * countersign inbox: the newest notifications for a business, the same messages the notifier
 * sends to Telegram. Without Telegram this is how you read digests, approvals and escalations.
 */
export async function inbox(deps: Deps, o: { business: string; limit?: string; kind?: string }) {
  const b = await getBusiness(deps.db, o.business);
  const r = await deps.db.query(
    `select id, created_at, kind, body, sent_at from notifications
     where (business_id = $1 or business_id is null) and ($2::text is null or kind = $2)
     order by created_at desc, id desc limit $3`,
    [b.id, o.kind ?? null, Number(o.limit ?? 20)],
  );
  return {
    business: o.business,
    notifications: r.rows.map((n) => ({
      id: (n.id as string).slice(0, 8),
      at: (n.created_at as Date).toISOString(),
      kind: n.kind,
      sent: n.sent_at !== null,
      body: n.body,
    })),
  };
}
