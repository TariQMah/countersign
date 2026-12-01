import { existsSync } from 'node:fs';
import { getBusiness } from '../../db/entities.js';
import { localDate, localTime } from '../../db/localtime.js';
import { withTx } from '../../db/pool.js';
import { setTicketStatus } from '../../harness/tickets.js';
import { insertNotification } from '../../notifier/notify.js';
import { getArtifact, readArtifact } from '../../review/artifacts.js';
import { registerJob, type SchedulerDeps } from '../../scheduler/jobs.js';

interface DigestResult {
  business: string;
  date: string;
  skipped: number;
  sent: number;
}

/** One business's digest for its local date. Returns null when it is not due. */
export async function digestBusiness(
  deps: SchedulerDeps,
  slug: string,
): Promise<DigestResult | null> {
  const cfg = deps.config.business(slug);
  const reddit = deps.config.reddit(slug);
  const now = deps.clock();
  if (localTime(now, cfg.timezone) < cfg.digest_time) return null;
  const date = localDate(now, cfg.timezone);
  const business = await getBusiness(deps.db, slug);
  const done = await deps.db.query(
    'select 1 from digests where business_id = $1 and digest_date = $2',
    [business.id, date],
  );
  if (done.rows.length) return null;

  // 1. Stale drafts are skipped and their tickets cancelled.
  const staleBefore = new Date(now.getTime() - reddit.fresh_hours * 3_600_000);
  const stale = await deps.db.query<{ id: string; ticket_id: string; thread_id: string }>(
    `select d.id, d.ticket_id, t.id as thread_id
       from reddit_drafts d
       join reddit_threads t on t.id = d.reddit_thread_id
       left join reddit_inbox i on i.id = t.reddit_inbox_id
      where d.business_id = $1 and d.status = 'drafted'
        and coalesce(i.created_at, t.created_at) < $2`,
    [business.id, staleBefore],
  );
  for (const s of stale.rows) {
    await withTx(deps.db, async (tx) => {
      await tx.query(`update reddit_drafts set status = 'skipped', decided_at = $2 where id = $1`, [
        s.id,
        now,
      ]);
      await tx.query('update reddit_threads set fresh = false where id = $1', [s.thread_id]);
    });
    await setTicketStatus(deps.db, deps.cp, deps.clock, s.ticket_id, 'cancelled');
  }

  // 2. The remaining drafts go to the owner: a header, then one notification per draft.
  const drafts = (
    await deps.db.query(
      `select d.id, d.artifact_id, t.subreddit, t.fit, t.url
         from reddit_drafts d join reddit_threads t on t.id = d.reddit_thread_id
        where d.business_id = $1 and d.status = 'drafted'
        order by t.fit desc, d.created_at, d.id`,
      [business.id],
    )
  ).rows;
  const bodies: { id: string; body: string }[] = [];
  for (const d of drafts) {
    const art = await getArtifact(deps.db, d.artifact_id);
    const reply = readArtifact(deps.dataDir, art).content;
    bodies.push({
      id: d.id,
      body: `${d.id.slice(0, 8)} r/${d.subreddit} fit ${d.fit}\n${d.url}\n${art.summary}\n\n${reply}`,
    });
  }
  await withTx(deps.db, async (tx) => {
    if (bodies.length) {
      await insertNotification(tx, {
        businessId: business.id,
        kind: 'digest',
        body: `${bodies.length} ${bodies.length === 1 ? 'draft' : 'drafts'} for ${date}`,
        dedupeKey: `digest:${business.id}:${date}`,
      });
      for (const b of bodies)
        await insertNotification(tx, {
          businessId: business.id,
          kind: 'digest',
          body: b.body,
          dedupeKey: `draft:${b.id}`,
        });
      await tx.query(
        `update reddit_drafts set status = 'sent_to_owner' where id = any($1::uuid[])`,
        [bodies.map((b) => b.id)],
      );
    }
    // 3. The digests row, whether or not anything was sent.
    await tx.query(
      'insert into digests (business_id, digest_date, sent_at) values ($1, $2, $3) on conflict do nothing',
      [business.id, date, now],
    );
  });
  return { business: slug, date, skipped: stale.rows.length, sent: bodies.length };
}

// reddit:digest: every 15 minutes; each business gets one digest per local date.
registerJob('reddit:digest', {
  schedule: '*/15 * * * *',
  async run(deps) {
    const out: DigestResult[] = [];
    for (const slug of deps.config.businesses()) {
      if (!existsSync(deps.config.path('businesses', slug, 'reddit.yaml'))) continue;
      const r = await digestBusiness(deps, slug);
      if (r) out.push(r);
    }
    return { digests: out };
  },
});
