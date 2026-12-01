import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scorecard } from '../../src/audit/scorecard.js';
import { getBusiness } from '../../src/db/entities.js';
import { insertReview } from '../../src/review/reviews.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { seedDraft } from '../helpers/reddit.js';

const IN_WEEK = '2026-12-02T10:00:00Z'; // 2026-W49
const BEFORE = '2026-11-25T10:00:00Z';

describe('scorecard', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps({ now: '2026-12-06T12:00:00Z' });
  });
  afterEach(async () => d.testDb.drop());

  it('4 approvals, 3 draft decisions, 1 objection reply, 2 escalations and 2 instructions make 25 owner minutes', async () => {
    const b = await getBusiness(d.db, 'demo');
    const dataDir = mkdtempSync(join(tmpdir(), 'score-'));
    for (const [i, at] of [IN_WEEK, IN_WEEK, IN_WEEK, IN_WEEK, BEFORE].entries())
      await d.db.query(
        `insert into approvals (business_id, subject_kind, subject_id, summary, status, decided_at)
         values ($1, 'proposal', gen_random_uuid(), $2, $3, $4)`,
        [b.id, `a${i}`, i % 2 ? 'denied' : 'approved', at],
      );
    for (let n = 1; n <= 4; n++) {
      const s = await seedDraft(d, dataDir, { pastedAt: BEFORE, n });
      const a = (await d.db.query('select * from artifacts where id = $1', [s.artifactId])).rows[0];
      if (n <= 3)
        await insertReview(d.db, {
          artifact: a,
          level: 'L4',
          reviewer: 'human',
          verdict: 'pass',
          reasons: [],
        });
      await d.db.query(
        `update reddit_drafts set status = 'posted', decided_at = $2 where id = $1`,
        [s.draftId, IN_WEEK],
      );
    }
    const proposal = async (fromOwner: boolean, choice: string | null) => {
      const p = await d.db.query(
        `insert into proposals (business_id, actor, title, impact, cost_musd, recurring, reversible, visibility,
           action_types, measure, undo, stop_rule, tier, from_owner, status, expires_at, created_at, decided_at)
         values ($1, 'owner', 't', 'i', 0, false, true, 'internal', '{}', 'm', 'u', 's', 1, $2, 'approved', $3, $3, $3)
         returning id`,
        [b.id, fromOwner, IN_WEEK],
      );
      await d.db.query(
        `insert into owner_decisions (proposal_id, objection, owner_choice) values ($1, $2, $3)`,
        [p.rows[0].id, choice ? 'objection' : null, choice],
      );
    };
    await proposal(true, 'proceed');
    await proposal(true, null);
    await proposal(false, null);
    for (const at of [IN_WEEK, IN_WEEK, BEFORE])
      await d.db.query(
        `insert into notifications (business_id, kind, body, created_at) values ($1, 'escalation', 'x', $2)`,
        [b.id, at],
      );
    const s = await scorecard(d, 'demo', '2026-W49');
    expect(s.owner_minutes).toBe(25);
    expect(s).toMatchObject({ business: 'demo', week: '2026-W49', review_misses: 0 });
    expect(Object.keys(s)).toEqual([
      'business',
      'week',
      'contribution_margin',
      'cost_per_signup',
      'owner_minutes',
      'review_misses',
      'model_spend_share',
    ]);
  });
});
