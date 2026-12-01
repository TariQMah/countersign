import type { Queryable } from '../db/pool.js';
import type { ArtifactRow } from './artifacts.js';

export type ReviewLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
export type Verdict = 'pass' | 'fail';

export interface ReviewRow {
  id: string;
  artifact_id: string;
  artifact_sha256: string;
  level: ReviewLevel;
  reviewer: string;
  reviewer_vendor: string | null;
  verdict: Verdict;
  reasons: string[];
  confidence: string | null;
  created_at: Date;
}

/** Inserts a reviews row recording a verdict on one artifact at one level. */
export async function insertReview(
  db: Queryable,
  r: {
    artifact: Pick<ArtifactRow, 'id' | 'sha256'>;
    level: ReviewLevel;
    reviewer: string;
    reviewerVendor?: string | null;
    verdict: Verdict;
    reasons: string[];
    confidence?: string | null;
  },
): Promise<ReviewRow> {
  const row = await db.query<ReviewRow>(
    `insert into reviews (artifact_id, artifact_sha256, level, reviewer, reviewer_vendor, verdict, reasons, confidence)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) returning *`,
    [
      r.artifact.id,
      r.artifact.sha256,
      r.level,
      r.reviewer,
      r.reviewerVendor ?? null,
      r.verdict,
      JSON.stringify(r.reasons),
      r.confidence ?? null,
    ],
  );
  return row.rows[0];
}

/** The L2 record, made on behalf of the agent that owns the ticket (fan-out calls it). */
export async function recordL2(
  db: Queryable,
  artifact: Pick<ArtifactRow, 'id' | 'sha256'>,
  agent: string,
  verdict: Verdict,
  reasons: string[],
): Promise<ReviewRow> {
  return insertReview(db, {
    artifact,
    level: 'L2',
    reviewer: `owner_agent:${agent}`,
    verdict,
    reasons,
  });
}
