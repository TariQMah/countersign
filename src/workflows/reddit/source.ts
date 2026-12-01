import type { Deps } from '../../cli/deps.js';
import { getBusiness } from '../../db/entities.js';

export interface RedditItem {
  inbox_id: string;
  url: string;
  subreddit: string;
  text: string;
}

/** Where Reddit threads come from. A licensed source would plug in here. */
export interface RedditSource {
  fetchNew(business: string): Promise<RedditItem[]>;
}

export const THREAD_URL = /^https:\/\/(www\.|old\.)?reddit\.com\/r\/([A-Za-z0-9_]+)\/comments\//;

/** Only owner-pasted threads: unprocessed reddit_inbox rows, oldest first, at most 50. */
export class ManualRedditSource implements RedditSource {
  constructor(private readonly deps: Deps) {}

  async fetchNew(business: string): Promise<RedditItem[]> {
    const b = await getBusiness(this.deps.db, business);
    const r = await this.deps.db.query<{ id: string; url: string; pasted_text: string }>(
      `select id, url, pasted_text from reddit_inbox where business_id = $1 and processed_at is null
       order by created_at, id limit 50`,
      [b.id],
    );
    return r.rows.map((x) => ({
      inbox_id: x.id,
      url: x.url,
      subreddit: THREAD_URL.exec(x.url)?.[2] ?? '',
      text: x.pasted_text,
    }));
  }
}

/** addThread: the CLI and /thread both land here. Returns the reply text. */
export async function addThread(
  deps: Deps,
  business: string,
  url: string,
  text: string,
): Promise<{ added: boolean; reply: string }> {
  const m = THREAD_URL.exec(url.trim());
  if (!m) return { added: false, reply: 'not a reddit thread url' };
  const subs = deps.config.reddit(business).subreddits;
  if (!Object.keys(subs).includes(m[2])) return { added: false, reply: 'subreddit not configured' };
  const b = await getBusiness(deps.db, business);
  const r = await deps.db.query(
    `insert into reddit_inbox (business_id, url, pasted_text) values ($1, $2, $3) on conflict (business_id, url) do nothing returning id`,
    [b.id, url.trim(), text.slice(0, 20_000)],
  );
  if (!r.rows[0]) return { added: false, reply: 'already added' };
  return { added: true, reply: `added ${r.rows[0].id.slice(0, 8)} from r/${m[2]}` };
}
