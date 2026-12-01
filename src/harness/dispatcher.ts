import { spawn } from 'node:child_process';
import type { Deps } from '../cli/deps.js';
import type { AgentRow, BusinessRow } from '../db/entities.js';
import { log } from '../log.js';
import { findEligibleTicket, hooks } from './run.js';

export interface ChildHandle {
  /** Resolves with the exit code. */
  exited: Promise<number>;
}

export type SpawnRun = (business: string, agent: string) => ChildHandle;

/** Starts `countersign run` as a child process of the current CLI. */
export const spawnPlatformRun: SpawnRun = (business, agent) => {
  const child = spawn(
    process.execPath,
    [process.argv[1], 'run', '--business', business, '--agent', agent],
    {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: process.env,
    },
  );
  return {
    exited: new Promise((resolve) => {
      child.on('error', () => resolve(1));
      child.on('close', (code) => resolve(code ?? 1));
    }),
  };
};

/** Starts `countersign run --resume <run_id>` as a child process. */
export const spawnPlatformResume = (runId: string): ChildHandle => {
  const child = spawn(process.execPath, [process.argv[1], 'run', '--resume', runId], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: process.env,
  });
  return {
    exited: new Promise((resolve) => {
      child.on('error', () => resolve(1));
      child.on('close', (code) => resolve(code ?? 1));
    }),
  };
};

/** starts one harness run at a time per agent, at most max_concurrent_runs at once. */
export class Dispatcher {
  private readonly active = new Map<string, Promise<number>>();

  constructor(
    private readonly deps: Deps,
    private readonly spawnRun: SpawnRun = spawnPlatformRun,
    private readonly spawnResume: (runId: string) => ChildHandle = spawnPlatformResume,
  ) {}

  private track(key: string, child: ChildHandle): void {
    const done = child.exited.then((code) => {
      this.active.delete(key);
      if (code !== 0)
        log.warn({ agent: key, code }, 'run exited non-zero; not retried until the next interval');
      return code;
    });
    this.active.set(key, done);
  }

  /** Runs marked by runs:recover are resumed first (run recovery). */
  private async resumeFlagged(max: number, started: string[]): Promise<void> {
    const flagged = await this.deps.db.query<{ id: string; agent: string; business: string }>(
      `select r.id, a.slug as agent, b.slug as business from runs r
         join agents a on a.id = r.agent_id join businesses b on b.id = a.business_id
       where r.status = 'running' and r.checkpoint->>'resume_requested' = 'true' order by r.updated_at`,
    );
    for (const f of flagged.rows) {
      if (this.active.size >= max) return;
      const key = `${f.business}/${f.agent}`;
      if (this.active.has(key)) continue;
      this.track(key, this.spawnResume(f.id));
      started.push(`${key}:resume`);
      log.info({ agent: key, run: f.id }, 'run resumed');
    }
  }

  get activeCount(): number {
    return this.active.size;
  }

  /** One pass. Returns the agents started, as `business/agent`. */
  async tick(): Promise<string[]> {
    const { db, config } = this.deps;
    const max = config.platform().max_concurrent_runs;
    const started: string[] = [];
    await this.resumeFlagged(max, started);
    const rows = await db.query<AgentRow & { business_slug: string }>(
      `select a.*, b.slug as business_slug from agents a
         join teams t on t.id = a.team_id
         join businesses b on b.id = a.business_id
       where not a.paused and not t.paused and not b.paused
       order by b.slug, a.slug`,
    );
    for (const agent of rows.rows) {
      if (this.active.size >= max) break;
      const key = `${agent.business_slug}/${agent.slug}`;
      if (this.active.has(key)) continue;
      const running = await db.query(
        `select 1 from runs where agent_id = $1 and status = 'running' limit 1`,
        [agent.id],
      );
      if (running.rows.length) continue;
      const business = (
        await db.query<BusinessRow>('select * from businesses where id = $1', [agent.business_id])
      ).rows[0];
      let ticket;
      try {
        ticket = await findEligibleTicket(this.deps, business, agent, hooks.offPeak);
      } catch (e) {
        log.error({ agent: key, err: (e as Error).message }, 'eligibility check failed');
        continue;
      }
      if (!ticket) continue;
      this.track(key, this.spawnRun(agent.business_slug, agent.slug));
      started.push(key);
      log.info({ agent: key, ticket: ticket.id }, 'run started');
    }
    return started;
  }

  /** Waits for every child started so far. */
  async drain(): Promise<void> {
    await Promise.all([...this.active.values()]);
  }

  /** The long-lived loop of the worker service. */
  async loop(signal?: AbortSignal): Promise<void> {
    const interval = this.deps.config.platform().dispatch_interval_seconds * 1000;
    while (!signal?.aborted) {
      try {
        await this.tick();
      } catch (e) {
        log.error({ err: (e as Error).message }, 'dispatch tick failed');
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, interval);
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
}
