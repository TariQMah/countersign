import { existsSync } from 'node:fs';
import { createPlatformTicket } from '../../harness/tickets.js';
import { registerJob, type SchedulerDeps } from '../../scheduler/jobs.js';

/** Businesses that have a reddit.yaml and whose market team is not paused. */
async function redditBusinesses(deps: SchedulerDeps): Promise<{ id: string; slug: string }[]> {
  const out: { id: string; slug: string }[] = [];
  for (const slug of deps.config.businesses()) {
    if (!existsSync(deps.config.path('businesses', slug, 'reddit.yaml'))) continue;
    const r = await deps.db.query(
      `select b.id, b.slug from businesses b join teams t on t.business_id = b.id and t.slug = 'market'
       where b.slug = $1 and not b.paused and not t.paused`,
      [slug],
    );
    if (r.rows[0]) out.push(r.rows[0]);
  }
  return out;
}

/** A not-yet-finished ticket of this type for growth: in the control plane, not closed in ticket_meta. */
async function hasActiveTicket(
  deps: SchedulerDeps,
  business: string,
  type: string,
): Promise<boolean> {
  const tickets = await deps.cp.listAssignedTickets(business, 'growth');
  for (const t of tickets) {
    if (!t.body.includes(`\ntype: ${type}\n`)) continue;
    const m = await deps.db.query('select status from ticket_meta where ticket_id = $1', [t.id]);
    const status = m.rows[0]?.status;
    if (!status || status === 'open' || status === 'in_progress') return true;
  }
  return false;
}

// reddit:scan: every 30 minutes, one reddit_scan ticket per business with unprocessed
// inbox rows and no reddit_scan ticket open or in progress.
registerJob('reddit:scan', {
  schedule: '*/30 * * * *',
  async run(deps) {
    const created: string[] = [];
    for (const b of await redditBusinesses(deps)) {
      const pending = await deps.db.query(
        'select 1 from reddit_inbox where business_id = $1 and processed_at is null limit 1',
        [b.id],
      );
      if (!pending.rows.length) continue;
      if (await hasActiveTicket(deps, b.slug, 'reddit_scan')) continue;
      const t = await createPlatformTicket(deps.cp, {
        business: b.slug,
        agent: 'growth',
        type: 'reddit_scan',
        title: `Reddit scan ${deps.clock().toISOString()}`,
      });
      created.push(t.id);
    }
    return { created };
  },
});

export { redditBusinesses };
