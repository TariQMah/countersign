import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Config } from '../../src/config/loader.js';
import { MemoryObjects } from '../../src/scheduler/objects.js';
import { runJob } from '../../src/scheduler/runner.js';
import { FakeD1 } from '../../src/testing/fake-d1.js';
import { editYaml, makeDeps, tempConfigDir, type TestDeps } from '../helpers/deps.js';

const hasPgTools = (() => {
  try {
    execFileSync('pg_dump', ['--version']);
    execFileSync('pg_restore', ['--version']);
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasPgTools)('backups', () => {
  let d: TestDeps;
  let d1: FakeD1;
  let objects: MemoryObjects;
  let dataDir: string;
  beforeEach(async () => {
    const dir = tempConfigDir();
    editYaml(dir, 'businesses/demo/business.yaml', (v) => ({ ...v, d1_database_id: 'db-demo' }));
    d = await makeDeps({ configDir: dir });
    d.config = new Config(dir);
    d1 = await new FakeD1().start();
    d1.db('db-demo').waitlist.push({ email: 'a@example.com', email_hash: 'h' });
    d1.addEvent('db-demo', { name: 'page_view' });
    objects = new MemoryObjects();
    dataDir = mkdtempSync(join(tmpdir(), 'data-'));
    mkdirSync(join(dataDir, 'artifacts', 'demo'), { recursive: true });
    writeFileSync(join(dataDir, 'artifacts', 'demo', 'x.md'), 'report');
  });
  afterEach(async () => {
    await d1.stop();
    await d.testDb.drop();
  });

  const sd = () => ({
    ...d,
    dataDir,
    objects,
    cloudflare: { token: 't', accountId: 'a', apiUrl: d1.apiUrl },
    extras: { databaseUrl: d.testDb.url },
  });

  it('writes three objects, prunes old prefixes, and a restore test of the newest dump passes', async () => {
    await objects.put('backups/2026-10-01/platform.dump', Buffer.from('old'));
    await objects.put('backups/2026-11-20/platform.dump', Buffer.from('recent'));
    const r = await runJob(sd(), 'backup:nightly');
    expect(r.ok).toBe(true);
    const keys = await objects.list('backups/2026-12-01/');
    expect(keys).toEqual([
      'backups/2026-12-01/artifacts.tar.gz',
      'backups/2026-12-01/d1-demo.jsonl',
      'backups/2026-12-01/platform.dump',
    ]);
    expect(await objects.list('backups/2026-10-01/')).toEqual([]);
    expect(await objects.list('backups/2026-11-20/')).toHaveLength(1);
    const d1Lines = (await objects.get('backups/2026-12-01/d1-demo.jsonl'))
      .toString()
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(d1Lines.map((l) => l.table)).toEqual(['waitlist', 'events']);
    expect((await objects.get('backups/2026-12-01/platform.dump')).subarray(0, 5).toString()).toBe(
      'PGDMP',
    );

    const t = await runJob(sd(), 'backup:restore-test');
    expect(t).toMatchObject({ ok: true, detail: 'restore ok 2026-12-01' });
  });

  it('a failing backup sends a job_failed notification', async () => {
    const r = await runJob({ ...sd(), objects: undefined }, 'backup:nightly');
    expect(r.ok).toBe(false);
    expect(
      (await d.db.query("select kind from notifications where kind = 'job_failed'")).rows,
    ).toHaveLength(1);
  });
});
