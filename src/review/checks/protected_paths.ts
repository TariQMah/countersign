import type { CheckFn } from './index.js';
import { registerCheck } from './index.js';
import { pass, fail } from './common.js';
import { changedPaths } from '../diff.js';
import { matchesAny } from '../glob.js';

// protected_paths: a diff that changes .github/**, or a path outside allowed_paths.
export const protectedPaths: CheckFn = (input) => {
  const paths = changedPaths(input.text);
  const reasons: string[] = [];
  for (const p of paths) {
    if (matchesAny(p, ['.github/**'])) reasons.push(`changes protected path ${p}`);
    else if (input.repo?.allowed_paths && !matchesAny(p, input.repo.allowed_paths))
      reasons.push(`changes ${p}, which is outside allowed_paths`);
  }
  return reasons.length ? fail(reasons) : pass();
};

registerCheck('protected_paths', protectedPaths);
