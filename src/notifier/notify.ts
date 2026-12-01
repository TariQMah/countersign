import type { Queryable } from '../db/pool.js';

export interface NewNotification {
  businessId: string | null;
  kind: string;
  body: string;
  dedupeKey?: string | null;
}

/**
 * Inserts a notifications row. A dedupe_key that already exists makes this a no-op. Returns
 * true if inserted. created_at is clock_timestamp(), so rows inserted in one transaction keep
 * their order when the notifier sends them.
 */
export async function insertNotification(db: Queryable, n: NewNotification): Promise<boolean> {
  const r = await db.query(
    `insert into notifications (business_id, kind, body, dedupe_key, created_at)
     values ($1, $2, $3, $4, clock_timestamp())
     on conflict (dedupe_key) do nothing returning id`,
    [n.businessId, n.kind, n.body, n.dedupeKey ?? null],
  );
  return r.rows.length > 0;
}
