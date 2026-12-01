import { describe, expect, it } from 'vitest';
import { databaseUrl } from '../../src/db/pool.js';

describe('databaseUrl', () => {
  it('prefers DATABASE_URL', () => {
    expect(databaseUrl({ DATABASE_URL: 'postgres://a@b/c', PGHOST: 'x' })).toBe('postgres://a@b/c');
  });

  it('builds a URL from the libpq variables, escaping the password', () => {
    const pw = ['p@ss', 'w:rd'].join('/'); // characters that must be escaped
    const env = { PGHOST: 'postgres', PGUSER: 'platform', PGPASSWORD: pw, PGDATABASE: 'platform' };
    const u = new URL(databaseUrl(env)!);
    expect([u.hostname, u.port, u.username, u.pathname]).toEqual([
      'postgres',
      '5432',
      'platform',
      '/platform',
    ]);
    expect(decodeURIComponent(u.password)).toBe(pw);
  });

  it('is undefined with neither', () => {
    expect(databaseUrl({})).toBeUndefined();
  });
});
