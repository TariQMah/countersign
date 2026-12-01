import type { CheckFn } from './index.js';
import { registerCheck } from './index.js';
import { pass, fail, lines } from './common.js';
import { SECRET_PATTERNS } from './patterns.js';

// secret_scan: never quotes the match, only where it is.
export const secretScan: CheckFn = (input) => {
  const reasons: string[] = [];
  for (const l of lines(input))
    SECRET_PATTERNS.forEach((re, i) => {
      if (re.test(l.text)) reasons.push(`possible secret (pattern ${i + 1}) at ${l.where}`);
    });
  return reasons.length ? fail(reasons) : pass();
};

registerCheck('secret_scan', secretScan);
