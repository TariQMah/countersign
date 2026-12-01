import type { CheckFn } from './index.js';
import { registerCheck } from './index.js';
import { pass, fail } from './common.js';

// length: check_params.min_chars and max_chars.
export const length: CheckFn = (input) => {
  const n = [...input.text].length;
  const min = Number(input.params.min_chars ?? 0);
  const max = Number(input.params.max_chars ?? Number.MAX_SAFE_INTEGER);
  if (n < min) return fail([`${n} characters, below min_chars ${min}`]);
  if (n > max) return fail([`${n} characters, above max_chars ${max}`]);
  return pass();
};

registerCheck('length', length);
