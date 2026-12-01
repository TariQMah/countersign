import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrationFiles } from '../../src/db/migrate.js';
import { createTestDb, type TestDb } from '../helpers/db.js';

describe('migrate', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb(false);
  });
  afterAll(async () => db.drop());

  const run = () =>
    execFileSync('node', ['--import', 'tsx', 'scripts/migrate.ts'], {
      env: { ...process.env, DATABASE_URL: db.url },
      encoding: 'utf8',
    }).trim();

  it('applies every file once, then nothing', async () => {
    expect(run()).toBe(`${migrationFiles().length} applied`);
    expect(run()).toBe('0 applied');
    const r = await db.pool.query('select count(*)::int as n from schema_migrations');
    expect(r.rows[0].n).toBe(migrationFiles().length);
  });

  it('creates the 0001 tables', async () => {
    const r = await db.pool.query(
      "select table_name from information_schema.tables where table_schema = 'platform' order by 1",
    );
    const names = r.rows.map((x) => x.table_name);
    for (const t of [
      'businesses',
      'teams',
      'agents',
      'objectives',
      'ticket_meta',
      'runs',
      'seat_usage',
    ])
      expect(names).toContain(t);
  });

  it('allows only one running run per ticket', async () => {
    const b = await db.pool.query(
      "insert into businesses (slug, name) values ('x', 'X') returning id",
    );
    const t = await db.pool.query(
      "insert into teams (business_id, slug) values ($1, 'build') returning id",
      [b.rows[0].id],
    );
    const a = await db.pool.query(
      "insert into agents (business_id, team_id, slug) values ($1, $2, 'engineer') returning id",
      [b.rows[0].id, t.rows[0].id],
    );
    await db.pool.query(
      "insert into runs (ticket_id, agent_id, status) values ('T1', $1, 'running')",
      [a.rows[0].id],
    );
    await expect(
      db.pool.query("insert into runs (ticket_id, agent_id, status) values ('T1', $1, 'running')", [
        a.rows[0].id,
      ]),
    ).rejects.toThrow();
  });
});
