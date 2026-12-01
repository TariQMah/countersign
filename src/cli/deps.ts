import { Config, DEFAULT_CONFIG_DIR } from '../config/loader.js';
import type { ControlPlane } from '../controlplane/port.js';
import { controlPlaneFromEnv } from '../controlplane/builtin.js';
import { systemClock, type Clock } from '../db/clock.js';
import { createPool, type Db } from '../db/pool.js';
import { GitHubHost } from '../githost/github.js';
import type { GitHost } from '../githost/port.js';
import { DEFAULT_DATA_DIR } from '../harness/run.js';

/** Everything a command needs. Tests build this object with fakes. */
export interface Deps {
  db: Db;
  cp: ControlPlane;
  config: Config;
  clock: Clock;
}

/** Builds real dependencies lazily, so commands that need no database never open one. */
export interface CliDeps extends Deps {
  githost: GitHost;
  dataDir: string;
  workerToken?: string;
  close(): Promise<void>;
}

export function lazyDeps(): CliDeps {
  let db: Db | undefined;
  let cp: ControlPlane | undefined;
  let githost: GitHost | undefined;
  const config = new Config(DEFAULT_CONFIG_DIR);
  return {
    get db() {
      db ??= createPool();
      return db;
    },
    get cp() {
      cp ??= controlPlaneFromEnv(() => this.db);
      return cp;
    },
    get githost() {
      githost ??= new GitHubHost(process.env.GITHUB_TOKEN_WORKER ?? '');
      return githost;
    },
    dataDir: DEFAULT_DATA_DIR,
    workerToken: process.env.GITHUB_TOKEN_WORKER || undefined,
    config,
    clock: systemClock,
    async close() {
      if (db) await db.end();
    },
  };
}

export type { Clock };
