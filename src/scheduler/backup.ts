import { databaseUrl as envDatabaseUrl } from '../db/pool.js';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { migrationFiles } from '../db/migrate.js';
import { PlatformError } from '../errors.js';
import { D1Client } from '../ledger/d1.js';
import { registerJob, type SchedulerDeps } from './jobs.js';

export const RESTORE_DB = 'platform_restore_test';

/** Runs a program and returns its standard output as bytes; fails on a non-zero exit. */
function capture(cmd: string, args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (b) => out.push(b));
    child.stderr.on('data', (b) => err.push(b));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else
        reject(
          new Error(
            `${cmd} exited with code ${code}: ${Buffer.concat(err).toString('utf8').slice(-500)}`,
          ),
        );
    });
    child.stdin.end(input ?? Buffer.alloc(0));
  });
}

function databaseUrl(deps: SchedulerDeps): string {
  const url = (deps.extras?.databaseUrl as string | undefined) ?? envDatabaseUrl();
  if (!url) throw new PlatformError('no_database', 'DATABASE_URL is not set');
  return url;
}

function withDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

const today = (deps: SchedulerDeps) => deps.clock().toISOString().slice(0, 10);

/**
 * backup:nightly: platform.dump (pg_dump -Fc), artifacts.tar.gz (data/artifacts) and one
 * d1-<business>.jsonl per business with a D1 database, under backups/<YYYY-MM-DD>/ in R2. Then deletes
 * date prefixes older than backup_retention_days.
 */
export async function backupNightly(deps: SchedulerDeps) {
  if (!deps.objects) throw new PlatformError('not_configured', 'R2 is not configured');
  const date = today(deps);
  const prefix = `backups/${date}/`;
  const written: string[] = [];
  const dump = await capture('pg_dump', ['-Fc', '--no-owner', '-d', databaseUrl(deps)]);
  await deps.objects.put(`${prefix}platform.dump`, dump);
  written.push(`${prefix}platform.dump`);
  const tarArgs = existsSync(join(deps.dataDir, 'artifacts'))
    ? ['-czf', '-', '-C', deps.dataDir, 'artifacts']
    : ['-czf', '-', '-T', '/dev/null'];
  await deps.objects.put(`${prefix}artifacts.tar.gz`, await capture('tar', tarArgs));
  written.push(`${prefix}artifacts.tar.gz`);
  for (const slug of deps.config.businesses()) {
    const id = deps.config.business(slug).d1_database_id;
    if (!id) continue;
    if (!deps.cloudflare?.token)
      throw new PlatformError('not_configured', 'CLOUDFLARE_API_TOKEN is not set');
    const d1 = new D1Client({ ...deps.cloudflare, databaseId: id });
    const lines: string[] = [];
    for (const table of ['waitlist', 'events'])
      for (const row of await d1.query(`select * from ${table}`))
        lines.push(JSON.stringify({ table, row }));
    await deps.objects.put(
      `${prefix}d1-${slug}.jsonl`,
      Buffer.from(lines.join('\n') + (lines.length ? '\n' : '')),
    );
    written.push(`${prefix}d1-${slug}.jsonl`);
  }
  const keep = deps.config.platform().backup_retention_days;
  const cutoff = new Date(deps.clock().getTime() - keep * 86_400_000).toISOString().slice(0, 10);
  const old = (await deps.objects.list('backups/')).filter((k) => {
    const d = /^backups\/(\d{4}-\d{2}-\d{2})\//.exec(k)?.[1];
    return d !== undefined && d < cutoff;
  });
  if (old.length) await deps.objects.deleteMany(old);
  return { written, deleted: old.length };
}

/**
 * backup:restore-test: restores the newest platform.dump into platform_restore_test, checks the
 * migrations and that businesses has a row, drops the database, and reports `restore ok <date>`.
 */
export async function restoreTest(deps: SchedulerDeps): Promise<string> {
  if (!deps.objects) throw new PlatformError('not_configured', 'R2 is not configured');
  const dumps = (await deps.objects.list('backups/'))
    .filter((k) => /^backups\/\d{4}-\d{2}-\d{2}\/platform\.dump$/.test(k))
    .sort();
  const newest = dumps.at(-1);
  if (!newest) throw new PlatformError('no_backup', 'no platform.dump found in R2');
  const date = newest.split('/')[1];
  const dump = await deps.objects.get(newest);
  const url = databaseUrl(deps);
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${RESTORE_DB} with (force)`);
    await admin.query(`create database ${RESTORE_DB}`);
    const target = withDatabase(url, RESTORE_DB);
    await capture('pg_restore', ['--no-owner', '--exit-on-error', '-d', target], dump);
    const c = new pg.Client({ connectionString: target });
    await c.connect();
    try {
      const m = await c.query('select count(*)::int as n from platform.schema_migrations');
      const b = await c.query('select count(*)::int as n from platform.businesses');
      if (m.rows[0].n !== migrationFiles().length)
        throw new Error(
          `restore check failed: ${m.rows[0].n} migrations restored, ${migrationFiles().length} expected`,
        );
      if (b.rows[0].n < 1) throw new Error('restore check failed: businesses is empty');
    } finally {
      await c.end();
    }
  } finally {
    await admin.query(`drop database if exists ${RESTORE_DB} with (force)`).catch(() => undefined);
    await admin.end();
  }
  return `restore ok ${date}`;
}

registerJob('backup:nightly', { schedule: '0 2 * * *', run: backupNightly });
registerJob('backup:restore-test', { schedule: '0 3 1 * *', run: restoreTest });
