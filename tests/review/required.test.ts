import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saveArtifact } from '../../src/review/artifacts.js';
import { missingLevels, requiredLevels } from '../../src/review/required.js';
import { insertReview } from '../../src/review/reviews.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

const pr = {
  visibility: 'internal' as const,
  kind: 'seat_loop' as const,
  human_posts: false,
  checks: ['tests', 'lint'],
};

describe('required levels', () => {
  it('follows the table', () => {
    expect(requiredLevels(pr, { delegated: false }, 1)).toEqual(['L0', 'L1', 'L3']);
    expect(requiredLevels(pr, { delegated: false }, 2)).toEqual(['L0', 'L1', 'L3', 'L4']);
    expect(
      requiredLevels(
        { visibility: 'public', kind: 'workflow', human_posts: true },
        { delegated: false },
        0,
      ),
    ).toEqual(['L0', 'L1', 'L4']);
    expect(
      requiredLevels(
        { visibility: 'internal', kind: 'workflow', human_posts: false },
        { delegated: true },
        0,
      ),
    ).toEqual(['L0', 'L2']);
    expect(
      requiredLevels(
        { visibility: 'customer', kind: 'workflow', human_posts: false },
        { delegated: true },
        1,
      ),
    ).toEqual(['L0', 'L1', 'L2', 'L3']);
  });

  describe('missingLevels', () => {
    let d: TestDeps;
    beforeAll(async () => {
      d = await makeDeps();
    });
    afterAll(async () => d.testDb.drop());

    it('names missing, failing and stale levels; the newest row decides', async () => {
      const b = (await d.db.query('select id, slug from businesses')).rows[0];
      const a = await saveArtifact(d.db, mkdtempSync(join(tmpdir(), 'data-')), {
        business: b,
        kind: 'diff',
        content: 'x',
        summary: 's',
      });
      expect(await missingLevels(d.db, a, pr, 1)).toEqual(['L0', 'L1', 'L3']);
      const ok = (
        level: 'L0' | 'L1' | 'L3',
        reviewer: string,
        verdict: 'pass' | 'fail' = 'pass',
        sha = a.sha256,
      ) =>
        insertReview(d.db, {
          artifact: { id: a.id, sha256: sha },
          level,
          reviewer,
          verdict,
          reasons: [],
        });
      await ok('L0', 'l0:tests');
      expect(await missingLevels(d.db, a, pr, 1)).toEqual(['L0', 'L1', 'L3']);
      await ok('L0', 'l0:lint');
      await ok('L1', 'haiku-5.5');
      await ok('L3', 'gemini-4-neon', 'pass', 'old-sha');
      expect(await missingLevels(d.db, a, pr, 1)).toEqual(['L3']);
      await ok('L3', 'gemini-4-neon');
      expect(await missingLevels(d.db, a, pr, 1)).toEqual([]);
      await ok('L1', 'haiku-5.5', 'fail');
      expect(await missingLevels(d.db, a, pr, 1)).toEqual(['L1']);
      expect(await missingLevels(d.db, a, { ...pr, checks: [] }, 0)).toEqual(['L1']);
    });
  });
});
