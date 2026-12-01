import type { CheckFn } from './index.js';
import { registerCheck } from './index.js';
import { pass, fail } from './common.js';

// unsubscribe: the body must contain {{unsubscribe_url}}.
export const unsubscribe: CheckFn = (input) =>
  input.text.includes('{{unsubscribe_url}}')
    ? pass()
    : fail(['the body has no {{unsubscribe_url}}']);

registerCheck('unsubscribe', unsubscribe);
