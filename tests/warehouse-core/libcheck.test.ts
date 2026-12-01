import { describe, expect, it } from 'vitest';
import { libCheck } from '../../src/warehouse/libcheck.js';

const NOW = new Date('2026-12-01T00:00:00Z');

function registry(o: {
  created?: string;
  latestAt?: string;
  license?: unknown;
  size?: number;
  downloads?: number;
  advisories?: { severity: string; title: string }[];
}): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    let body: unknown;
    if (u.includes('/downloads/point/last-week/')) body = { downloads: o.downloads ?? 900_000 };
    else if (u.endsWith('/-/npm/v1/security/advisories/bulk')) {
      const req = JSON.parse(String(init?.body));
      body = { [Object.keys(req)[0]]: o.advisories ?? [] };
    } else
      body = {
        time: {
          created: o.created ?? '2019-01-01T00:00:00Z',
          '2.1.0': o.latestAt ?? '2026-10-01T00:00:00Z',
        },
        'dist-tags': { latest: '2.1.0' },
        versions: {
          '2.1.0': { license: o.license ?? 'MIT', dist: { unpackedSize: o.size ?? 120_000 } },
        },
      };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

describe('library allowlist check', () => {
  it('passes a mature, maintained, popular, permissive, small package with no advisories', async () => {
    expect(await libCheck('csv-parse@2.1.0', { fetch: registry({}), now: NOW })).toEqual({
      pass: true,
      failures: [],
    });
  });

  it('names each rule that fails', async () => {
    const r = await libCheck('young@2.1.0', {
      fetch: registry({
        created: '2026-06-01T00:00:00Z',
        latestAt: '2026-01-01T00:00:00Z',
        license: 'GPL-3.0',
        size: 9_000_000,
        downloads: 120,
        advisories: [
          { severity: 'low', title: 'minor' },
          { severity: 'critical', title: 'remote code execution' },
        ],
      }),
      now: NOW,
    });
    expect(r.pass).toBe(false);
    expect(r.failures).toEqual([
      'first published 365 days ago or less',
      'newest version is older than 180 days',
      '120 downloads last week (at least 50,000)',
      'licence GPL-3.0 is not allowed',
      'unpacked size 9000000 is above 5 MB',
      'advisories: critical remote code execution',
    ]);
  });

  it('an unknown version fails, and a scoped name is read', async () => {
    expect(await libCheck('@scope/pkg@9.9.9', { fetch: registry({}), now: NOW })).toEqual({
      pass: false,
      failures: ['@scope/pkg has no version 9.9.9'],
    });
    await expect(libCheck('nover', { fetch: registry({}) })).rejects.toMatchObject({
      code: 'bad_args',
    });
  });
});
