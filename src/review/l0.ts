import type { RepoConfig, TicketTypeConfig } from '../config/schemas.js';
import type { Queryable } from '../db/pool.js';
import type { ArtifactRow } from './artifacts.js';
import './checks/all.js';
import { runChecks, type CheckInput } from './checks/index.js';
import { insertReview } from './reviews.js';

export interface L0Input {
  artifact: Pick<ArtifactRow, 'id' | 'sha256'>;
  type: Pick<TicketTypeConfig, 'checks' | 'check_params'>;
  /** The text the checks read and any extras. */
  checked: { text: string; extra?: Record<string, unknown> };
  business: NonNullable<CheckInput['business']>;
  worktree?: string;
  repo?: RepoConfig;
  timeoutSeconds?: number;
}

/**
 * runL0: runs every check in the ticket type's checks and inserts one reviews row per check,
 * level L0, reviewer l0:<name>. Returns the per-check results.
 */
export async function runL0(db: Queryable, input: L0Input) {
  const results = await runChecks(input.type.checks, {
    text: input.checked.text,
    extra: input.checked.extra ?? {},
    params: input.type.check_params,
    business: input.business,
    worktree: input.worktree,
    repo: input.repo
      ? {
          test_command: input.repo.test_command,
          lint_command: input.repo.lint_command,
          allowed_paths: input.repo.allowed_paths,
          pii_allow_globs: input.repo.pii_allow_globs,
        }
      : undefined,
    timeoutSeconds: input.timeoutSeconds,
  });
  for (const r of results)
    await insertReview(db, {
      artifact: input.artifact,
      level: 'L0',
      reviewer: `l0:${r.name}`,
      reviewerVendor: null,
      verdict: r.result.pass ? 'pass' : 'fail',
      reasons: r.result.reasons,
    });
  return results;
}
