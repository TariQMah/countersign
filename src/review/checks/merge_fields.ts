import type { CheckFn } from './index.js';
import { registerCheck } from './index.js';
import { pass, fail } from './common.js';

// merge_fields: only {{email}} and {{unsubscribe_url}} may appear.
export const mergeFields: CheckFn = (input) => {
  const bad = [...input.text.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)]
    .map((m) => m[1])
    .filter((n) => n !== 'email' && n !== 'unsubscribe_url');
  return bad.length ? fail([...new Set(bad)].map((n) => `unknown merge field {{${n}}}`)) : pass();
};

registerCheck('merge_fields', mergeFields);
