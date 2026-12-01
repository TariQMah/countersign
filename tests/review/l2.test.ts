import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saveArtifact } from '../../src/review/artifacts.js';
import { recordL2 } from '../../src/review/reviews.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('L2 record', () => {
  let d: TestDeps;
  beforeAll(async () => {
    d = await makeDeps();
  });
  afterAll(async () => d.testDb.drop());

  it('inserts an L2 row with reviewer owner_agent:<agent>', async () => {
    const b = (await d.db.query('select id, slug from businesses')).rows[0];
    const a = await saveArtifact(d.db, mkdtempSync(join(tmpdir(), 'data-')), {
      business: b,
      kind: 'batch',
      content: '{}',
      summary: 'batch',
      delegated: true,
    });
    const r = await recordL2(d.db, a, 'growth', 'pass', ['sample clean']);
    expect(r).toMatchObject({
      level: 'L2',
      reviewer: 'owner_agent:growth',
      verdict: 'pass',
      reasons: ['sample clean'],
      artifact_sha256: a.sha256,
    });
  });
});
