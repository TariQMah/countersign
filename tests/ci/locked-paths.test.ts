import { describe, expect, it } from 'vitest';
import { lockedPathsVerdict } from '../../scripts/locked-paths.js';

describe('locked paths', () => {
  it('a pull request that edits a charter fails without the label and passes with it', () => {
    const files = ['src/a.ts', 'config/agents/engineer/charter.md'];
    expect(lockedPathsVerdict(files, [])).toEqual({
      pass: false,
      locked: ['config/agents/engineer/charter.md'],
    });
    expect(lockedPathsVerdict(files, ['owner-change']).pass).toBe(true);
  });

  it('covers every locked path and leaves others alone', () => {
    const locked = [
      'config/agents/growth/charter.md',
      'config/agents/chief/rubrics/weekly_plan.md',
      'config/agents/engineer/evals/planted/pull_request.jsonl',
      'config/businesses/demo/agents/growth/evals/x.jsonl',
      'config/tiers.yaml',
      'config/models.catalog.yaml',
      'config/prompts/l1_checker.md',
      'config/prompts/l3_review.md',
      'config/prompts/premortem.md',
      'warehouse/allowlist.lock',
      '.github/workflows/ci.yml',
    ];
    for (const f of locked) expect([f, lockedPathsVerdict([f], ['bug']).pass]).toEqual([f, false]);
    const free = [
      'config/prompts/reddit_draft.md',
      'config/platform.yaml',
      'config/agents/engineer/models.yaml',
      'src/x.ts',
      'README.md',
    ];
    expect(lockedPathsVerdict(free, []).pass).toBe(true);
  });
});
