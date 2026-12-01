import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runJob } from '../../src/scheduler/runner.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { seedDraft } from '../helpers/reddit.js';

describe('reddit:digest', () => {
  let d: TestDeps;
  let dataDir: string;
  beforeEach(async () => {
    d = await makeDeps({ now: '2026-12-01T08:00:00Z' });
    dataDir = mkdtempSync(join(tmpdir(), 'digest-'));
  });
  afterEach(async () => d.testDb.drop());

  const run = () => runJob({ ...d, dataDir }, 'reddit:digest');
  const notes = async () =>
    (
      await d.db.query(
        "select body, dedupe_key from notifications where kind = 'digest' order by created_at, id",
      )
    ).rows;

  it('three runs in one local day after digest_time: one header, two drafts, the stale one skipped, one digests row', async () => {
    const fresh1 = await seedDraft(d, dataDir, { pastedAt: '2026-12-01T06:00:00Z', n: 1, fit: 5 });
    const fresh2 = await seedDraft(d, dataDir, { pastedAt: '2026-11-30T12:00:00Z', n: 2 });
    const stale = await seedDraft(d, dataDir, { pastedAt: '2026-11-28T12:00:00Z', n: 3 });

    // before digest_time (09:00 UTC) nothing happens
    await run();
    expect(await notes()).toHaveLength(0);
    expect((await d.db.query('select * from digests')).rows).toHaveLength(0);

    for (const at of ['2026-12-01T09:00:00Z', '2026-12-01T09:15:00Z', '2026-12-01T23:45:00Z']) {
      d.setNow(at);
      await run();
    }
    const n = await notes();
    expect(n).toHaveLength(3);
    expect(n[0].body).toBe('2 drafts for 2026-12-01');
    expect(n[1].dedupe_key).toBe(`draft:${fresh1.draftId}`);
    expect(n[1].body).toBe(
      `${fresh1.draftId.slice(0, 8)} r/SaaS fit 5\nhttps://www.reddit.com/r/SaaS/comments/s1/post/\n` +
        'Summary 1\n\nReply number 1.',
    );
    expect(n[2].dedupe_key).toBe(`draft:${fresh2.draftId}`);

    const status = async (id: string) =>
      (await d.db.query('select status from reddit_drafts where id = $1', [id])).rows[0].status;
    expect(await status(fresh1.draftId)).toBe('sent_to_owner');
    expect(await status(fresh2.draftId)).toBe('sent_to_owner');
    expect(await status(stale.draftId)).toBe('skipped');
    expect(
      (await d.db.query('select fresh from reddit_threads where id = $1', [stale.threadId])).rows[0]
        .fresh,
    ).toBe(false);
    expect(d.cp.statusOf(stale.ticketId)).toBe('cancelled');
    expect((await d.db.query('select digest_date::text as date from digests')).rows).toEqual([
      { date: '2026-12-01' },
    ]);

    // the next local day sends nothing new but still records its digests row
    d.setNow('2026-12-02T09:00:00Z');
    await run();
    expect(await notes()).toHaveLength(3);
    expect((await d.db.query('select * from digests')).rows).toHaveLength(2);
  });
});
