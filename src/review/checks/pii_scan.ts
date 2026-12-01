import type { CheckFn } from './index.js';
import { registerCheck } from './index.js';
import { pass, fail, lines } from './common.js';
import { disallowedEmails, PHONE_PATTERN } from './patterns.js';

// pii_scan: email addresses outside example and allowed domains, and phone numbers.
export const piiScan: CheckFn = (input) => {
  const allowed = input.business?.allowedDomains ?? [];
  const reasons: string[] = [];
  for (const l of lines(input, input.repo?.pii_allow_globs ?? [])) {
    for (const col of disallowedEmails(l.text, allowed))
      reasons.push(`email address at ${l.where}, column ${col + 1}`);
    for (const m of l.text.matchAll(PHONE_PATTERN))
      reasons.push(`phone number at ${l.where}, column ${(m.index ?? 0) + 1}`);
  }
  return reasons.length ? fail(reasons) : pass();
};

registerCheck('pii_scan', piiScan);
