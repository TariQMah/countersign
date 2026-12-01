import type { TicketTypeConfig } from '../config/schemas.js';
import type { Queryable } from '../db/pool.js';
import type { ArtifactRow } from './artifacts.js';
import type { ReviewLevel } from './reviews.js';

/**
 * requiredLevels: the review levels that must hold a passing review.
 * L0 always; L1 for visible types and seat loops; L2 for delegated artifacts;
 * L3 for tier 1 and 2 unless the owner posts it; L4 for tier 2 or human-posted types.
 */
export function requiredLevels(
  type: Pick<TicketTypeConfig, 'visibility' | 'kind' | 'human_posts'>,
  artifact: Pick<ArtifactRow, 'delegated'>,
  tier: number,
): ReviewLevel[] {
  const out: ReviewLevel[] = ['L0'];
  if (type.visibility === 'customer' || type.visibility === 'public' || type.kind === 'seat_loop')
    out.push('L1');
  if (artifact.delegated) out.push('L2');
  if (tier >= 1 && !type.human_posts) out.push('L3');
  if (tier === 2 || type.human_posts) out.push('L4');
  return out;
}

interface Newest {
  reviewer: string;
  verdict: string;
  artifact_sha256: string;
}

/**
 * The required levels among L0 to L3 that are not satisfied (gate step 6). A level is satisfied when
 * its newest reviews row for the artifact passes and matches the artifact's sha256. L0 is satisfied
 * when, for every check name, the newest L0 row with that reviewer passes; an empty checks list
 * satisfies it. L4 is never checked here.
 */
export async function missingLevels(
  db: Queryable,
  artifact: Pick<ArtifactRow, 'id' | 'sha256' | 'delegated'>,
  type: Pick<TicketTypeConfig, 'visibility' | 'kind' | 'human_posts' | 'checks'>,
  tier: number,
): Promise<ReviewLevel[]> {
  const missing: ReviewLevel[] = [];
  for (const level of requiredLevels(type, artifact, tier)) {
    if (level === 'L4') continue;
    if (level === 'L0') {
      for (const check of type.checks) {
        const r = await db.query<Newest>(
          `select reviewer, verdict, artifact_sha256 from reviews
           where artifact_id = $1 and level = 'L0' and reviewer = $2 order by created_at desc, id desc limit 1`,
          [artifact.id, `l0:${check}`],
        );
        const row = r.rows[0];
        if (!row || row.verdict !== 'pass' || row.artifact_sha256 !== artifact.sha256) {
          missing.push('L0');
          break;
        }
      }
      continue;
    }
    const r = await db.query<Newest>(
      `select reviewer, verdict, artifact_sha256 from reviews
       where artifact_id = $1 and level = $2 order by created_at desc, id desc limit 1`,
      [artifact.id, level],
    );
    const row = r.rows[0];
    if (!row || row.verdict !== 'pass' || row.artifact_sha256 !== artifact.sha256)
      missing.push(level);
  }
  return missing;
}
