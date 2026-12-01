import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

export const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', 'db', 'migrations');

export function migrationFiles(dir = MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
}

/** Applies pending migrations in filename order, one transaction each. Returns the count applied. */
export async function migrate(connectionString: string, dir = MIGRATIONS_DIR): Promise<number> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('create schema if not exists platform');
    await client.query(
      'create table if not exists platform.schema_migrations (version text primary key, applied_at timestamptz not null default now())',
    );
    const done = new Set(
      (
        await client.query<{ version: string }>('select version from platform.schema_migrations')
      ).rows.map((r) => r.version),
    );
    let applied = 0;
    for (const file of migrationFiles(dir)) {
      const version = file.replace(/\.sql$/, '');
      if (done.has(version)) continue;
      const sql = readFileSync(join(dir, file), 'utf8');
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query(
          'insert into platform.schema_migrations (version, applied_at) values ($1, now())',
          [version],
        );
        await client.query('commit');
      } catch (e) {
        await client.query('rollback');
        throw new Error(`migration ${file} failed: ${(e as Error).message}`, { cause: e });
      }
      applied++;
    }
    return applied;
  } finally {
    await client.end();
  }
}
