import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getBusiness } from '../../src/db/entities.js';
import { runJob } from '../../src/scheduler/runner.js';
import { redditStats, redditStatsText } from '../../src/workflows/reddit/stats.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { seedDraft } from '../helpers/reddit.js';

describe('learning report', () => {
  let d: TestDeps;
  let dataDir: string;
  beforeEach(async () => {
    d = await makeDeps({ now: '2026-12-07T06:00:00Z' }); // a Monday
    dataDir = mkdtempSync(join(tmpdir(), 'stats-'));
  });
  afterEach(async () => d.testDb.drop());

  /** In the 7-day window: 4 threads (one skipped, one posted, one posted edited, one waiting); outside it: 1 posted. */
  async function seed() {
    const b = await getBusiness(d.db, 'demo');
    const inWin = '2026-12-03T10:00:00Z';
    const old = '2026-11-20T10:00:00Z';
    const ids = [];
    for (let n = 1; n <= 4; n++) ids.push(await seedDraft(d, dataDir, { pastedAt: inWin, n }));
    const outside = await seedDraft(d, dataDir, { pastedAt: old, n: 5 });
    await d.db.query('update reddit_drafts set created_at = $1', [inWin]);
    await d.db.query('update reddit_drafts set created_at = $1 where id = $2', [
      old,
      outside.draftId,
    ]);
    const set = (id: string, status: string, edited: boolean | null, at: string) =>
      d.db.query(
        'update reddit_drafts set status = $2, posted_edited = $3, decided_at = $4 where id = $1',
        [id, status, edited, at],
      );
    await set(ids[0].draftId, 'skipped', null, '2026-12-04T10:00:00Z');
    await set(ids[1].draftId, 'posted', false, '2026-12-04T10:00:00Z');
    await set(ids[2].draftId, 'posted', true, '2026-12-05T10:00:00Z');
    await set(outside.draftId, 'posted', true, '2026-11-21T10:00:00Z');

    const signup = (ref: string, source: string, campaign: string, at: string) =>
      d.db.query(
        `insert into demand_events (business_id, step, email_hash, utm_source, utm_campaign, occurred_at, external_ref)
         values ($1, 'signup', 'h', $2, $3, $4, $5)`,
        [b.id, source, campaign, at, ref],
      );
    await signup('a', 'reddit', 'reddit-saas', inWin);
    await signup('b', 'reddit', 'reddit-saas', inWin);
    await signup('c', 'reddit', 'reddit-startups', inWin);
    await signup('d', 'email', 'launch', inWin);
    await signup('e', 'reddit', 'reddit-saas', old);
    await d.db.query(
      `insert into demand_events (business_id, step, email_hash, utm_source, utm_campaign, occurred_at, external_ref)
       values ($1, 'pricing_answer', 'h', 'reddit', 'reddit-saas', $2, 'f')`,
      [b.id, inWin],
    );

    for (let i = 0; i < 12; i++)
      await d.db.query(
        `insert into pain_points (business_id, category, phrase, count, last_seen) values ($1, 'pricing', $2, $3, $4)`,
        [b.id, `phrase ${String(i).padStart(2, '0')}`, i + 1, inWin],
      );
    await d.db.query(
      `insert into pain_points (business_id, category, phrase, count, last_seen) values ($1, 'other', 'old one', 99, $2)`,
      [b.id, old],
    );
  }

  it('every count matches the seed', async () => {
    await seed();
    const s = await redditStats(d, 'demo', 7);
    expect(s).toMatchObject({
      threads_scored: 4,
      drafts_created: 4,
      drafts_posted: 2,
      drafts_posted_edited: 1,
      drafts_skipped: 1,
      signups_by_campaign: [
        { utm_campaign: 'reddit-saas', signups: 2 },
        { utm_campaign: 'reddit-startups', signups: 1 },
      ],
    });
    expect(s.top_pain_points).toHaveLength(10);
    expect(s.top_pain_points[0]).toEqual({ category: 'pricing', phrase: 'phrase 11', count: 12 });
    expect(s.top_pain_points[9]).toEqual({ category: 'pricing', phrase: 'phrase 02', count: 3 });
    expect(redditStatsText(s)).toContain('drafts posted: 2 (1 after editing)');

    const all = await redditStats(d, 'demo', 30);
    expect(all).toMatchObject({ threads_scored: 5, drafts_posted: 3, drafts_posted_edited: 2 });
    expect(all.top_pain_points[0].phrase).toBe('old one');
  });

  it('reddit:learn saves a report artifact with no ticket and sends reddit_weekly once', async () => {
    await seed();
    await runJob({ ...d, dataDir }, 'reddit:learn');
    await runJob({ ...d, dataDir }, 'reddit:learn');
    const arts = (
      await d.db.query("select ticket_id, author_model from artifacts where kind = 'report'")
    ).rows;
    expect(arts).toEqual([{ ticket_id: null, author_model: null }]);
    const n = (await d.db.query("select body from notifications where kind = 'reddit_weekly'"))
      .rows;
    expect(n).toHaveLength(1);
    expect(n[0].body).toContain('threads scored: 4');
    expect((await d.db.query('select * from llm_calls')).rows).toHaveLength(0);
  });
});
