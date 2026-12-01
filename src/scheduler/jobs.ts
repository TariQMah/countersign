import type { Deps } from '../cli/deps.js';
import type { PublisherClient } from '../publisher/client.js';

/** What the scheduler's jobs need. Each service only holds its own variables. */
export interface SchedulerDeps extends Deps {
  dataDir: string;
  publisher?: PublisherClient;
  /** Cloudflare API access for D1 (ingest, backups). */
  cloudflare?: { token: string; accountId: string; apiUrl?: string; fetch?: typeof fetch };
  /** Object storage for backups (R2). */
  objects?: import('./objects.js').ObjectStore;
  /** Extra hooks later milestones use. */
  extras?: Record<string, unknown>;
}

export interface JobDef {
  /** Cron pattern, UTC. */
  schedule: string;
  run(deps: SchedulerDeps): Promise<unknown>;
}

/** Job name → definition. Later milestones add their jobs here. */
export const JOBS: Record<string, JobDef> = {};

export function registerJob(name: string, def: JobDef): void {
  JOBS[name] = def;
}
