import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleCommand } from '../../src/notifier/commands.js';
import { decideDraft } from '../../src/workflows/reddit/decisions.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { seedDraft } from '../helpers/reddit.js';

describe('owner decisions', () => {
  let d: TestDeps;
  let dataDir: string;
  beforeEach(async () => {
    d = await makeDeps();
    dataDir = mkdtempSync(join(tmpdir(), 'decide-'));
  });
  afterEach(async () => d.testDb.drop());

  const draft = async (id: string) =>
    (await d.db.query('select * from reddit_drafts where id = $1', [id])).rows[0];
  const l4 = async (artifactId: string) =>
    (
      await d.db.query(
        `select reviewer, verdict, reasons from reviews where level = 'L4' and artifact_id = $1`,
        [artifactId],
      )
    ).rows;

  it('/posted <id> edited → posted, posted_edited true, an L4 pass row, ticket done', async () => {
    const s = await seedDraft(d, dataDir, {
      pastedAt: '2026-12-01T06:00:00Z',
      n: 1,
      status: 'sent_to_owner',
    });
    expect(await handleCommand(d, `/posted ${s.draftId.slice(0, 8)} edited`)).toBe(
      `posted ${s.draftId.slice(0, 8)} (edited)`,
    );
    expect(await draft(s.draftId)).toMatchObject({ status: 'posted', posted_edited: true });
    expect((await draft(s.draftId)).decided_at).not.toBeNull();
    expect(await l4(s.artifactId)).toEqual([{ reviewer: 'human', verdict: 'pass', reasons: [] }]);
    expect(d.cp.statusOf(s.ticketId)).toBe('done');
    // a second decision is refused
    expect(await handleCommand(d, `/skip ${s.draftId}`)).toMatch(/^error already_decided/);
  });

  it('/skip and countersign reddit posted without --edited', async () => {
    const a = await seedDraft(d, dataDir, { pastedAt: '2026-12-01T06:00:00Z', n: 1 });
    const b = await seedDraft(d, dataDir, { pastedAt: '2026-12-01T06:00:00Z', n: 2 });
    expect(await handleCommand(d, `/skip ${a.draftId}`)).toBe(`skipped ${a.draftId.slice(0, 8)}`);
    expect(await draft(a.draftId)).toMatchObject({ status: 'skipped', posted_edited: null });
    expect(await l4(a.artifactId)).toEqual([
      { reviewer: 'human', verdict: 'fail', reasons: ['skipped'] },
    ]);
    expect(d.cp.statusOf(a.ticketId)).toBe('cancelled');

    expect(await decideDraft(d, b.draftId, 'posted')).toMatchObject({
      status: 'posted',
      posted_edited: false,
    });
    expect(d.cp.statusOf(b.ticketId)).toBe('done');
    expect(await handleCommand(d, '/posted')).toBe('usage: /posted <id> [edited]');
  });
});
