import type { CheckFn } from './index.js';
import { registerCheck } from './index.js';
import { pass, fail } from './common.js';

// banned_claims: any non-empty, non-comment line of banned_claims.txt, ignoring case.
export const bannedClaims: CheckFn = (input) => {
  const text = input.text.toLowerCase();
  const hits = (input.business?.bannedClaims ?? []).filter((c) => text.includes(c.toLowerCase()));
  return hits.length ? fail(hits.map((h) => `contains the banned claim "${h}"`)) : pass();
};

registerCheck('banned_claims', bannedClaims);
