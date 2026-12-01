import type { CheckFn } from './index.js';
import { registerCheck } from './index.js';
import { fail, pass } from './common.js';
import { URL_PATTERN } from './patterns.js';

interface SubredditRules {
  allow_links: boolean;
  allow_product_mention: boolean;
  banned_phrases?: string[];
}

// sub_rules: the subreddit's own rules, applied to a draft reply.
export const subRules: CheckFn = (input) => {
  const sub = (input.extra.subreddit ?? {}) as SubredditRules;
  const text = input.text;
  const lower = text.toLowerCase();
  const reasons: string[] = [];
  if (sub.allow_links === false && [...text.matchAll(URL_PATTERN)].length > 0)
    reasons.push('the subreddit does not allow links, and the reply contains one');
  if (sub.allow_product_mention === false) {
    if (input.extra.mentions_product === true)
      reasons.push(
        'the subreddit does not allow product mentions, and the reply mentions the product',
      );
    const name = input.business?.name?.toLowerCase();
    if (name && lower.includes(name))
      reasons.push(
        'the subreddit does not allow product mentions, and the reply names the business',
      );
  }
  for (const p of sub.banned_phrases ?? [])
    if (p && lower.includes(p.toLowerCase()))
      reasons.push(`the reply contains the banned phrase "${p}"`);
  return reasons.length ? fail(reasons) : pass();
};

registerCheck('sub_rules', subRules);
