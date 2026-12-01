import { localDate, startOfLocalDay } from '../../db/localtime.js';
import { createPlatformTicket } from '../../harness/tickets.js';
import { registerCallSpec } from '../calls.js';
import { registerWorkflow } from '../index.js';
import { ManualRedditSource, type RedditItem } from './source.js';

export const SCORE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['fit', 'pain_category', 'pain_phrases'],
  properties: {
    fit: { type: 'integer', minimum: 0, maximum: 5 },
    pain_category: { type: 'string' },
    pain_phrases: { type: 'array', maxItems: 3, items: { type: 'string' } },
  },
};
registerCallSpec('reddit_scan', 'score', {
  prompt_file: 'reddit_score.md',
  response_schema: SCORE_SCHEMA,
});

const THREAD_CHARS = 6000;

/**
 * Cleans a pain phrase in code: lowercase, keep only a-z, 0-9, space, apostrophe and hyphen,
 * collapse spaces, trim, cut to 80. A phrase that is empty or contains a stoplist entry is dropped.
 */
export function cleanPhrase(raw: string, stoplist: string[]): string | null {
  const p = raw
    .toLowerCase()
    .replace(/[^a-z0-9 '-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (!p) return null;
  if (stoplist.some((s) => s && p.includes(s))) return null;
  return p;
}

interface Score {
  fit: number;
  pain_category: string;
  pain_phrases: string[];
}

// reddit_scan. Only the three typed fields leave this workflow: the thread text is never
// copied into a ticket, a comment, notes.md or another agent's context.
registerWorkflow('reddit_scan', async (ctx) => {
  const { rc } = ctx;
  const { deps, business } = rc;
  const reddit = deps.config.reddit(business.slug);
  const cfg = deps.config.business(business.slug);
  const stoplist = deps.config.injectionStoplist();
  const items = await ctx.once<RedditItem[]>('items', () =>
    new ManualRedditSource(deps).fetchNew(business.slug),
  );
  const scored: string[] = [];
  for (const item of items) {
    const body = await ctx.artifact({
      kind: 'text',
      content: item.text,
      summary: `r/${item.subreddit} thread`,
    });
    const schema = {
      ...SCORE_SCHEMA,
      properties: {
        ...SCORE_SCHEMA.properties,
        pain_category: { type: 'string', enum: reddit.pain_categories },
      },
    };
    const r = await ctx.call({
      call: 'score',
      prompt_file: 'reddit_score.md',
      vars: {
        product_one_liner: cfg.product_one_liner,
        subreddit: item.subreddit,
        pain_categories: reddit.pain_categories.join(', '),
        thread_text: item.text.slice(0, THREAD_CHARS),
      },
      response_schema: schema,
    });
    const s = r.parsed as Score;
    const phrases = [
      ...new Set(
        s.pain_phrases.map((p) => cleanPhrase(p, stoplist)).filter((p): p is string => p !== null),
      ),
    ];
    const threadId = await ctx.once(`thread:${item.inbox_id}`, async () => {
      const now = deps.clock();
      const t = await deps.db.query(
        `insert into reddit_threads (business_id, reddit_inbox_id, url, subreddit, body_artifact_id, fit, fresh, pain_category, scored_at)
         values ($1, $2, $3, $4, $5, $6, true, $7, $8) returning id`,
        [
          business.id,
          item.inbox_id,
          item.url,
          item.subreddit,
          body.id,
          s.fit,
          s.pain_category,
          now,
        ],
      );
      for (const phrase of phrases)
        await deps.db.query(
          `insert into pain_points (business_id, category, phrase, count, last_seen) values ($1, $2, $3, 1, $4)
           on conflict (business_id, category, phrase) do update set count = pain_points.count + 1, last_seen = $4`,
          [business.id, s.pain_category, phrase, now],
        );
      await deps.db.query('update reddit_inbox set processed_at = $2 where id = $1', [
        item.inbox_id,
        now,
      ]);
      return t.rows[0].id as string;
    });
    scored.push(threadId);
  }

  // Drafts: the best-fitting threads, up to drafts_per_day for the local day.
  await ctx.once('draft-tickets', async () => {
    const tz = cfg.timezone;
    const today = await deps.db.query(
      'select count(*)::int as n from reddit_drafts where business_id = $1 and created_at >= $2',
      [business.id, startOfLocalDay(deps.clock(), tz)],
    );
    let count: number = today.rows[0].n;
    const candidates = await deps.db.query<{ id: string }>(
      `select id from reddit_threads where id = any($1::uuid[]) and fit >= $2 order by fit desc, scored_at, id`,
      [scored, reddit.min_fit],
    );
    const created: string[] = [];
    for (const c of candidates.rows) {
      if (count >= reddit.drafts_per_day) break;
      const t = await createPlatformTicket(deps.cp, {
        business: business.slug,
        agent: 'growth',
        type: 'reddit_draft',
        title: `Draft reply ${c.id.slice(0, 8)}`,
        params: { thread: c.id },
      });
      created.push(t.id);
      count++;
    }
    return { created, local_date: localDate(deps.clock(), tz) };
  });
  return { summary: `scored ${items.length} threads` };
});
