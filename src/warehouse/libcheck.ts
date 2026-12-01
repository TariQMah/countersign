import { PlatformError } from '../errors.js';

export const LICENSES = ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC'];
const DAY = 86_400_000;

export interface LibCheckResult {
  pass: boolean;
  failures: string[];
}

/**
 * countersign warehouse lib-check <name>@<version>: reads the public npm registry. Passes
 * only when every rule holds.
 */
export async function libCheck(
  spec: string,
  o: { fetch?: typeof fetch; now?: Date; registry?: string; downloadsApi?: string } = {},
): Promise<LibCheckResult> {
  const at = spec.lastIndexOf('@');
  if (at <= 0) throw new PlatformError('bad_args', 'give <name>@<version>');
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  const f = o.fetch ?? fetch;
  const now = (o.now ?? new Date()).getTime();
  const registry = (o.registry ?? 'https://registry.npmjs.org').replace(/\/+$/, '');
  const downloads = (o.downloadsApi ?? 'https://api.npmjs.org').replace(/\/+$/, '');
  const failures: string[] = [];
  const getJson = async (url: string, init?: RequestInit) => {
    const res = await f(url, init);
    if (!res.ok) throw new PlatformError('registry_error', `${url}: HTTP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  };
  const encoded = name.startsWith('@')
    ? `@${encodeURIComponent(name.slice(1))}`
    : encodeURIComponent(name);
  const doc = (await getJson(`${registry}/${encoded}`)) as {
    time?: Record<string, string>;
    versions?: Record<string, { license?: unknown; dist?: { unpackedSize?: number } }>;
    'dist-tags'?: { latest?: string };
  };
  const v = doc.versions?.[version];
  if (!v) return { pass: false, failures: [`${name} has no version ${version}`] };

  const created = Date.parse(doc.time?.created ?? '');
  if (!(now - created > 365 * DAY)) failures.push('first published 365 days ago or less');
  const latest = doc['dist-tags']?.latest;
  const newest = Date.parse((latest && doc.time?.[latest]) ?? '');
  if (!(now - newest <= 180 * DAY)) failures.push('newest version is older than 180 days');

  const dl = (await getJson(`${downloads}/downloads/point/last-week/${name}`)) as {
    downloads?: number;
  };
  if (!((dl.downloads ?? 0) >= 50_000))
    failures.push(`${dl.downloads ?? 0} downloads last week (at least 50,000)`);

  const license = typeof v.license === 'string' ? v.license : '';
  if (!LICENSES.includes(license)) failures.push(`licence ${license || 'unknown'} is not allowed`);
  const size = v.dist?.unpackedSize;
  if (typeof size !== 'number' || size > 5 * 1024 * 1024)
    failures.push(`unpacked size ${size ?? 'unknown'} is above 5 MB`);

  const adv = (await getJson(`${registry}/-/npm/v1/security/advisories/bulk`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ [name]: [version] }),
  })) as Record<string, { severity?: string; title?: string }[]>;
  const bad = (adv[name] ?? []).filter((a) => a.severity === 'high' || a.severity === 'critical');
  if (bad.length)
    failures.push(
      `advisories: ${bad.map((a) => `${a.severity} ${a.title ?? ''}`.trim()).join('; ')}`,
    );
  return { pass: failures.length === 0, failures };
}
