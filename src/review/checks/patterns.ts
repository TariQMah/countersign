/** The detection patterns, as JavaScript regular expressions. */
export const SECRET_PATTERNS: RegExp[] = [
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /github_pat_[A-Za-z0-9_]{40,}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /(api[_-]?key|secret|password|token)\s*[:=]\s*['"][^'"\s]{16,}['"]/i,
];
export const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
export const PHONE_PATTERN = /\+\d{10,15}/g;
export const URL_PATTERN = /https?:\/\/[^\s)>\]]+/g;

export const EXAMPLE_DOMAINS = ['example.com', 'example.org', 'example.net'];

/** True when host equals a domain or is a subdomain of one. */
export function hostAllowed(host: string, domains: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return domains.some((d) => {
    const dd = d.toLowerCase();
    return h === dd || h.endsWith(`.${dd}`);
  });
}

/** Email addresses in a line whose domain is not allowed. */
export function disallowedEmails(text: string, allowedDomains: readonly string[]): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(EMAIL_PATTERN)) {
    const domain = m[0].split('@')[1];
    if (!hostAllowed(domain, [...EXAMPLE_DOMAINS, ...allowedDomains])) out.push(m.index ?? 0);
  }
  return out;
}
