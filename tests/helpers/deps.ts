import { cpSync, existsSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import type { Deps } from '../../src/cli/deps.js';
import { businessCreate } from '../../src/cli/commands/core.js';
import { Config, DEFAULT_CONFIG_DIR } from '../../src/config/loader.js';
import { FakeControlPlane } from '../../src/testing/fake-control-plane.js';
import type { Clock } from '../../src/db/clock.js';
import { createTestDb, type TestDb } from './db.js';

/** Copies the repository config/ folder to a temporary directory the test may change. */
export function tempConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'platform-config-'));
  cpSync(DEFAULT_CONFIG_DIR, dir, { recursive: true });
  return dir;
}

/** Reads a YAML file under dir, lets fn change it, and writes it back. */
export function editYaml(dir: string, rel: string, fn: (v: any) => any): void {
  const p = join(dir, rel);
  const v = existsSync(p) ? parse(readFileSync(p, 'utf8')) : {};
  writeFileSync(p, stringify(fn(v) ?? v));
}

export interface TestDeps extends Deps {
  cp: FakeControlPlane;
  testDb: TestDb;
  setNow(d: Date | string): void;
}

/** A migrated database, the demo business created, a FakeControlPlane and a settable clock. */
export async function makeDeps(opts: { configDir?: string; now?: string } = {}): Promise<TestDeps> {
  const testDb = await createTestDb();
  let now = new Date(opts.now ?? '2026-12-01T12:00:00Z');
  const clock: Clock = () => new Date(now.getTime());
  const deps: TestDeps = {
    db: testDb.pool,
    cp: new FakeControlPlane(),
    config: new Config(opts.configDir ?? tempConfigDir()),
    clock,
    testDb,
    setNow(d) {
      now = new Date(d);
    },
  };
  await businessCreate(deps, 'demo');
  return deps;
}
