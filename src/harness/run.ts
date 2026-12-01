import { join } from 'node:path';
import type { Deps } from '../cli/deps.js';
import type { TicketTypeConfig } from '../config/schemas.js';
import type { Comment, Ticket } from '../controlplane/port.js';
import { getAgent, getBusiness, type AgentRow, type BusinessRow } from '../db/entities.js';
import { PlatformError } from '../errors.js';
import type { GitHost } from '../githost/port.js';
import { buildContext } from './context.js';
import { FRONT_MATTER_TEMPLATE, parseFrontMatter } from './frontmatter.js';
import {
  endRun,
  recordRead,
  escalate,
  getRun,
  type RunRow,
  type RunStatus,
  type TicketMetaRow,
} from './records.js';
import { runSeatLoopFull } from './seat-loop-full.js';
import type { PublisherClient } from '../publisher/client.js';
import { makeWorkflowCtx, RunSignal } from './escalation.js';
import type { LlmClient } from '../llmproxy/client.js';
import { WORKFLOWS } from '../workflows/index.js';
import '../workflows/all.js';
import { hooks } from './hooks.js';
import { computeTier } from './tier.js';
import { setTicketStatus } from './tickets.js';

/** The dependencies of one harness run. */
export interface RunDeps extends Deps {
  githost: GitHost;
  /** The shared data/ volume: artifacts/, repos/, worktrees/. */
  dataDir: string;
  /** GITHUB_TOKEN_WORKER, used only by git over HTTPS. */
  workerToken?: string;
  /** The llm-proxy client; defaults to LLM_PROXY_URL. */
  llm?: LlmClient;
  /** The publisher client; defaults to PUBLISHER_URL. */
  publisher?: PublisherClient;
}

export const DEFAULT_DATA_DIR = join(import.meta.dirname, '..', '..', 'data');

export interface RunContext {
  deps: RunDeps;
  run: RunRow;
  ticket: Ticket;
  meta: TicketMetaRow;
  type: TicketTypeConfig;
  business: BusinessRow;
  agent: AgentRow;
  comments: Comment[];
  context: string;
  params: Record<string, unknown> | null;
}

/** What an executor reports back; the lifecycle applies it in step 9. */
export interface RunOutcome {
  status: Exclude<RunStatus, 'running'>;
  /** Ticket status to set, unless escalated (escalation sets awaiting_owner). */
  ticketStatus?: TicketMetaRow['status'];
  summary: string;
  escalate?: string;
}

export type RunResult =
  | { result: 'paused' | 'idle' | 'awaiting_owner' | 'busy' }
  | { result: 'ran'; run_id: string; ticket_id: string; status: RunStatus };

async function isPaused(deps: Deps, business: BusinessRow, agent: AgentRow): Promise<boolean> {
  if (business.paused || agent.paused) return true;
  const team = await deps.db.query('select paused from teams where id = $1', [agent.team_id]);
  return Boolean(team.rows[0]?.paused);
}

async function ticketMeta(deps: Deps, ticketId: string): Promise<TicketMetaRow | undefined> {
  const r = await deps.db.query<TicketMetaRow>('select * from ticket_meta where ticket_id = $1', [
    ticketId,
  ]);
  return r.rows[0];
}

/** Off-peak test for ticket types with off_peak_only (first model of the worker call). */
export type OffPeakCheck = (business: string, type: TicketTypeConfig) => boolean;

/** Run step 2. Returns the oldest eligible ticket, or null. */
export async function findEligibleTicket(
  deps: Deps,
  business: BusinessRow,
  agent: AgentRow,
  offPeak?: OffPeakCheck,
): Promise<Ticket | null> {
  const tickets = await deps.cp.listAssignedTickets(business.slug, agent.slug);
  const delayMs = deps.config.platform().requeue_delay_minutes * 60_000;
  for (const t of tickets) {
    const meta = await ticketMeta(deps, t.id);
    if (meta && meta.status !== 'open' && meta.status !== 'in_progress') continue;
    const runs = await deps.db.query<{ status: RunStatus; ended_at: Date | null }>(
      `select status, ended_at from runs where ticket_id = $1 order by created_at desc, started_at desc limit 1`,
      [t.id],
    );
    const running = await deps.db.query(
      `select 1 from runs where ticket_id = $1 and status = 'running'`,
      [t.id],
    );
    if (running.rows.length) continue;
    const newest = runs.rows[0];
    if (
      newest?.status === 'requeued' &&
      newest.ended_at &&
      deps.clock().getTime() - newest.ended_at.getTime() < delayMs
    )
      continue;
    if (meta && offPeak) {
      const type = deps.config.agentModels(business.slug, agent.slug)[meta.ticket_type];
      if (type?.off_peak_only && !offPeak(business.slug, type)) continue;
    }
    return t;
  }
  return null;
}

/** Validates the front-matter block. Returns a problem description, or the parsed fields. */
async function validateBlock(deps: Deps, business: BusinessRow, ticket: Ticket) {
  const fm = parseFrontMatter(ticket.body);
  if (!fm.ok) return { problem: fm.problem } as const;
  const v = fm.value;
  const type = deps.config.agentModels(business.slug, ticket.agent)[v.type];
  if (!type)
    return { problem: `type ${v.type} is not a ticket type of agent ${ticket.agent}` } as const;
  if (type.kind === 'seat_loop') {
    if (!v.repo) return { problem: 'repo is required for this ticket type' } as const;
    if (!deps.config.repos(business.slug)[v.repo])
      return { problem: `repo ${v.repo} is not a key in repos.yaml` } as const;
  }
  if (v.goal !== 'business') {
    const g = await deps.db.query(
      'select 1 from objectives where id::text = $1 and business_id = $2',
      [v.goal, business.id],
    );
    if (!g.rows.length)
      return { problem: `goal ${v.goal} names an objective that does not exist` } as const;
  }
  return { value: v, type } as const;
}

/** Run step 3: ensure the ticket_meta row exists (re-read after a reopen). */
export async function ensureTicketMeta(
  deps: Deps,
  business: BusinessRow,
  agent: AgentRow,
  ticket: Ticket,
): Promise<TicketMetaRow> {
  const existing = await ticketMeta(deps, ticket.id);
  if (existing && existing.ticket_type !== 'invalid') return existing;
  const fresh = existing ? await deps.cp.getTicket(ticket.id) : ticket;
  const r = await validateBlock(deps, business, fresh);
  const now = deps.clock();
  if ('problem' in r) {
    const inserted = await deps.db.query(
      `insert into ticket_meta (ticket_id, business_id, agent_id, ticket_type, tier, repo, goal_ref,
         definition_of_done, status, updated_at, created_at)
       values ($1, $2, $3, 'invalid', 0, null, 'business', $4, 'awaiting_owner', $5, $5)
       on conflict (ticket_id) do update set ticket_type = 'invalid', tier = 0, status = 'awaiting_owner', updated_at = $5
       returning (xmax = 0) as is_insert`,
      [ticket.id, business.id, agent.id, fresh.title, now],
    );
    if (inserted.rows[0]?.is_insert || existing) {
      await deps.cp.addComment(
        ticket.id,
        'system',
        `This ticket cannot run: ${r.problem}.\n\nThe body must begin with this block:\n\n${FRONT_MATTER_TEMPLATE}\n\n` +
          'Correct the body, then run `countersign ticket reopen <ticket_id>`.',
      );
      await deps.cp.mirrorStatus(ticket.id, 'awaiting_owner');
    }
    return (await ticketMeta(deps, ticket.id))!;
  }
  const tier = computeTier(deps.config.tiers(), {
    actionTypes: r.type.action_types,
    visibility: r.type.visibility,
    reversible: true,
    costMusd: 0,
  });
  await deps.db.query(
    `insert into ticket_meta (ticket_id, business_id, agent_id, ticket_type, tier, repo, goal_ref,
       definition_of_done, status, updated_at, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9, $9)
     on conflict (ticket_id) do update set ticket_type = $4, tier = $5, repo = $6, goal_ref = $7,
       definition_of_done = $8, updated_at = $9`,
    [
      ticket.id,
      business.id,
      agent.id,
      r.value.type,
      tier,
      r.value.repo,
      r.value.goal,
      r.value.dod,
      now,
    ],
  );
  return (await ticketMeta(deps, ticket.id))!;
}

/** Inserts the running run; returns null if another process already holds the ticket. */
async function startRun(deps: Deps, ticketId: string, agentId: string): Promise<RunRow | null> {
  const now = deps.clock();
  try {
    const r = await deps.db.query<RunRow>(
      `insert into runs (ticket_id, agent_id, status, started_at, updated_at) values ($1, $2, 'running', $3, $3)
       returning *`,
      [ticketId, agentId, now],
    );
    return r.rows[0];
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return null;
    throw e;
  }
}

/** Executors by ticket kind. Workflows register themselves on import. */
export type Executor = (rc: RunContext) => Promise<RunOutcome>;
/** Kind workflow: the ticket type maps to one function in the workflow registry. */
const runWorkflow: Executor = async (rc) => {
  const fn = WORKFLOWS[rc.meta.ticket_type];
  if (!fn)
    throw new PlatformError('not_implemented', `no workflow registered for ${rc.meta.ticket_type}`);
  const result = (await fn(makeWorkflowCtx(rc))) ?? {};
  return {
    status: 'succeeded',
    ticketStatus: result.ticketStatus ?? 'done',
    summary: result.summary ?? 'workflow finished',
  };
};

const executors: Partial<Record<TicketTypeConfig['kind'], Executor>> = {
  seat_loop: runSeatLoopFull,
  workflow: runWorkflow,
};

/** Translates a RunSignal into an outcome (escalate, cancel, requeue, run ceiling). */
async function signalOutcome(rc: RunContext, s: RunSignal): Promise<RunOutcome> {
  switch (s.kind) {
    case 'cancel':
      return { status: 'failed', ticketStatus: 'cancelled', summary: s.reason };
    case 'ceiling':
      return { status: 'ceiling_hit', summary: s.reason, escalate: s.reason };
    case 'requeue': {
      const n = await rc.deps.db.query(
        `select count(*)::int as n from runs where ticket_id = $1 and status = 'requeued' and id <> $2`,
        [rc.ticket.id, rc.run.id],
      );
      const max = rc.deps.config.platform().max_requeues;
      if (n.rows[0].n >= max)
        return {
          status: 'failed',
          summary: s.reason,
          escalate: `${s.reason}; already requeued ${n.rows[0].n} times (max_requeues ${max})`,
        };
      return { status: 'requeued', ticketStatus: 'open', summary: `${s.reason}; requeued` };
    }
    default:
      return { status: 'failed', summary: s.reason, escalate: s.reason };
  }
}

export function registerExecutor(kind: TicketTypeConfig['kind'], fn: Executor): void {
  executors[kind] = fn;
}

export { hooks, type LifecycleHooks } from './hooks.js';

/** Builds the run context for a run row (used by a fresh run and by --resume). */
export async function loadRunContext(
  deps: RunDeps,
  run: RunRow,
  ticket: Ticket,
): Promise<RunContext> {
  const meta = (await ticketMeta(deps, run.ticket_id))!;
  const business = await getBusiness(deps.db, ticket.businessSlug);
  const agent = await getAgent(deps.db, business.id, ticket.agent);
  const type = deps.config.agentModels(business.slug, agent.slug)[meta.ticket_type];
  if (!type) throw new PlatformError('unknown_ticket_type', `no ticket type ${meta.ticket_type}`);
  const comments = await deps.cp.listComments(ticket.id);
  // Run step 5: record what this agent has read.
  await recordRead(deps, ticket.id, agent.slug, comments);
  const fm = parseFrontMatter(ticket.body);
  const base = {
    deps,
    run,
    ticket,
    meta,
    type,
    business,
    agent,
    comments,
    params: fm.ok ? fm.value.params : null,
  };
  if (hooks.afterComments) await hooks.afterComments(base);
  const measured = hooks.measured ? await hooks.measured(deps, business.id) : [];
  const context = buildContext(deps.config, {
    business: business.slug,
    agent: agent.slug,
    ticketType: meta.ticket_type,
    title: ticket.title,
    body: ticket.body,
    dod: meta.definition_of_done,
    comments,
    measured,
  });
  return { ...base, context };
}

/** Executes a loaded run and applies run step 9. */
export async function executeRun(rc: RunContext): Promise<RunStatus> {
  const { deps } = rc;
  const executor = executors[rc.type.kind];
  let outcome: RunOutcome;
  try {
    if (!executor)
      throw new PlatformError('not_implemented', `no executor for kind ${rc.type.kind}`);
    outcome = await executor(rc);
  } catch (e) {
    outcome =
      e instanceof RunSignal
        ? await signalOutcome(rc, e)
        : {
            status: 'failed',
            summary: (e as Error).message,
            escalate: `run error: ${(e as Error).message}`,
          };
  }
  await endRun(deps.db, deps.clock, rc.run.id, outcome.status);
  if (outcome.escalate) {
    await escalate(
      deps,
      { ticketId: rc.ticket.id, businessId: rc.business.id, title: rc.ticket.title },
      outcome.escalate,
    );
  } else if (outcome.ticketStatus) {
    await setTicketStatus(deps.db, deps.cp, deps.clock, rc.ticket.id, outcome.ticketStatus);
  }
  await deps.cp.addComment(
    rc.ticket.id,
    'system',
    `Run ${rc.run.id.slice(0, 8)} ${outcome.status}: ${outcome.summary}`,
  );
  return outcome.status;
}

/** countersign run --business <b> --agent <a>: one run. */
export async function runOnce(
  deps: RunDeps,
  opts: { business: string; agent: string },
): Promise<RunResult> {
  const business = await getBusiness(deps.db, opts.business);
  const agent = await getAgent(deps.db, business.id, opts.agent);
  if (await isPaused(deps, business, agent)) return { result: 'paused' };
  const ticket = await findEligibleTicket(deps, business, agent, hooks.offPeak);
  if (!ticket) return { result: 'idle' };
  const meta = await ensureTicketMeta(deps, business, agent, ticket);
  if (meta.status === 'awaiting_owner') return { result: 'awaiting_owner' };
  const run = await startRun(deps, ticket.id, agent.id);
  if (!run) return { result: 'busy' };
  await setTicketStatus(deps.db, deps.cp, deps.clock, ticket.id, 'in_progress');
  let rc: RunContext;
  try {
    rc = await loadRunContext(deps, run, ticket);
  } catch (e) {
    await endRun(deps.db, deps.clock, run.id, 'failed');
    await escalate(
      deps,
      { ticketId: ticket.id, businessId: business.id, title: ticket.title },
      (e as Error).message,
    );
    return { result: 'ran', run_id: run.id, ticket_id: ticket.id, status: 'failed' };
  }
  const status = await executeRun(rc);
  return { result: 'ran', run_id: run.id, ticket_id: ticket.id, status };
}

/** countersign run --resume <run_id>: continues a run with the same runs row. */
export async function resumeRun(deps: RunDeps, runId: string): Promise<RunResult> {
  const run = await getRun(deps.db, runId);
  if (!run) throw new PlatformError('not_found', `no run ${runId}`);
  if (run.status !== 'running')
    throw new PlatformError('not_running', `run ${runId} is ${run.status}`);
  await deps.db.query(
    `update runs set checkpoint = checkpoint || '{"resume_requested": false}'::jsonb where id = $1`,
    [runId],
  );
  const ticket = await deps.cp.getTicket(run.ticket_id);
  const rc = await loadRunContext(deps, run, ticket);
  const status = await executeRun(rc);
  return { result: 'ran', run_id: run.id, ticket_id: ticket.id, status };
}
