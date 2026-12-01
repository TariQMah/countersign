import { existsSync } from 'node:fs';
import type { Deps } from '../../cli/deps.js';
import { getBusiness } from '../../db/entities.js';
import { localDate } from '../../db/localtime.js';
import { PlatformError } from '../../errors.js';
import { insertNotification } from '../../notifier/notify.js';
import { saveArtifact } from '../../review/artifacts.js';
import { registerJob } from '../../scheduler/jobs.js';

export interface RedditStats {
  business: string;
  days: number;
  from: string;
  to: string;
  threads_scored: number;
  drafts_created: number;
  drafts_posted: number;
  drafts_posted_edited: number;
  drafts_skipped: number;
  signups_by_campaign: { utm_campaign: string; signups: number }[];
  top_pain_points: { category: string; phrase: string; count: number }[];
}

/**
 * countersign reddit stats: counts for the last `days` days, ending now. Pain points are
 * those seen in the period, highest cumulative count first. No model is called.
 */
export async function redditStats(deps: Deps, slug: string, days: number): Promise<RedditStats> {
  if (!Number.isInteger(days) || days < 1 || days > 366)
    throw new PlatformError('bad_args', '--days must be a whole number from 1 to 366');
  const b = await getBusiness(deps.db, slug);
  const to = deps.clock();
  const from = new Date(to.getTime() - days * 86_400_000);
  const p = [b.id, from, to];
  const one = async (sql: string) => (await deps.db.query(sql, p)).rows[0].n as number;
  const decided = (extra: string) =>
    one(
      `select count(*)::int as n from reddit_drafts
        where business_id = $1 and decided_at >= $2 and decided_at <= $3 and ${extra}`,
    );
  const signups = await deps.db.query(
    `select utm_campaign, count(*)::int as signups from demand_events
      where business_id = $1 and occurred_at >= $2 and occurred_at <= $3
        and step = 'signup' and utm_source = 'reddit'
      group by utm_campaign order by signups desc, utm_campaign collate "C"`,
    p,
  );
  const pains = await deps.db.query(
    `select category, phrase, count from pain_points
      where business_id = $1 and last_seen >= $2 and last_seen <= $3
      order by count desc, category collate "C", phrase collate "C" limit 10`,
    p,
  );
  return {
    business: slug,
    days,
    from: from.toISOString(),
    to: to.toISOString(),
    threads_scored: await one(
      `select count(*)::int as n from reddit_threads
        where business_id = $1 and scored_at >= $2 and scored_at <= $3`,
    ),
    drafts_created: await one(
      `select count(*)::int as n from reddit_drafts
        where business_id = $1 and created_at >= $2 and created_at <= $3`,
    ),
    drafts_posted: await decided(`status = 'posted'`),
    drafts_posted_edited: await decided(`status = 'posted' and posted_edited`),
    drafts_skipped: await decided(`status = 'skipped'`),
    signups_by_campaign: signups.rows,
    top_pain_points: pains.rows,
  };
}

/** The same values as plain lines, for --format text and the weekly notification. */
export function redditStatsText(s: RedditStats): string {
  const lines = [
    `Reddit, ${s.business}, last ${s.days} days`,
    `threads scored: ${s.threads_scored}`,
    `drafts created: ${s.drafts_created}`,
    `drafts posted: ${s.drafts_posted} (${s.drafts_posted_edited} after editing)`,
    `drafts skipped: ${s.drafts_skipped}`,
    `signups from reddit: ${s.signups_by_campaign.reduce((n, c) => n + c.signups, 0)}`,
    ...s.signups_by_campaign.map((c) => `  ${c.utm_campaign || '(no campaign)'}: ${c.signups}`),
    'top pain points:',
    ...(s.top_pain_points.length
      ? s.top_pain_points.map((p) => `  ${p.count} × ${p.category}: ${p.phrase}`)
      : ['  none']),
  ];
  return lines.join('\n');
}

// reddit:learn: Mondays 06:00 UTC, the 7-day stats as a report artifact (no ticket) and a
// reddit_weekly notification.
registerJob('reddit:learn', {
  schedule: '0 6 * * 1',
  async run(deps) {
    const out: { business: string; artifact_id: string }[] = [];
    for (const slug of deps.config.businesses()) {
      if (!existsSync(deps.config.path('businesses', slug, 'reddit.yaml'))) continue;
      const b = await getBusiness(deps.db, slug);
      const s = await redditStats(deps, slug, 7);
      const text = redditStatsText(s);
      const art = await saveArtifact(deps.db, deps.dataDir, {
        business: b,
        kind: 'report',
        content: JSON.stringify(s, null, 2),
        summary: `Reddit weekly report to ${s.to.slice(0, 10)}`,
      });
      const date = localDate(deps.clock(), deps.config.business(slug).timezone);
      await insertNotification(deps.db, {
        businessId: b.id,
        kind: 'reddit_weekly',
        body: text,
        dedupeKey: `reddit_weekly:${b.id}:${date}`,
      });
      out.push({ business: slug, artifact_id: art.id });
    }
    return { reports: out };
  },
});
