import type { CheckFn } from './index.js';
import { registerCheck } from './index.js';
import { pass, fail } from './common.js';
import { hostAllowed, URL_PATTERN } from './patterns.js';

// link_policy: at most max_links URLs, each on an allowed domain or a subdomain of one.
export const linkPolicy: CheckFn = (input) => {
  const urls = [...input.text.matchAll(URL_PATTERN)].map((m) => m[0]);
  const max = Number(input.params.max_links ?? Number.MAX_SAFE_INTEGER);
  const reasons: string[] = [];
  if (urls.length > max) reasons.push(`${urls.length} links, above max_links ${max}`);
  const allowed = input.business?.allowedDomains ?? [];
  urls.forEach((u, i) => {
    let host: string;
    try {
      host = new URL(u).hostname;
    } catch {
      host = '';
    }
    if (!host || !hostAllowed(host, allowed))
      reasons.push(`link ${i + 1} goes to ${host || 'an unreadable host'}, not an allowed domain`);
  });
  return reasons.length ? fail(reasons) : pass();
};

registerCheck('link_policy', linkPolicy);
