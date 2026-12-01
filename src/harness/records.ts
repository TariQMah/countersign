import type { ControlPlane, TicketStatus } from '../controlplane/port.js';
import type { Clock } from '../db/clock.js';
import type { Queryable } from '../db/pool.js';
import { insertNotification } from '../notifier/notify.js';
import { setTicketStatus } from './tickets.js';

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'ceiling_hit' | 'requeued';

export interface RunRow {
  id: string;
  ticket_id: string;
  agent_id: string;
  status: RunStatus;
  attempt_index: number;
  revision_count: number;
  step_count: number;
  tokens_in: number;
  tokens_out: number;
  cost_musd: number;
  checkpoint: Record<string, unknown>;
  started_at: Date;
  updated_at: Date;
  ended_at: Date | null;
}

export interface TicketMetaRow {
  ticket_id: string;
  business_id: string;
  agent_id: string;
  ticket_type: string;
  tier: number;
  repo: string | null;
  goal_ref: string;
  definition_of_done: string;
  status: TicketStatus;
  bounce_count: number;
  updated_at: Date;
}

export async function getRun(db: Queryable, runId: string): Promise<RunRow> {
  const r = await db.query<RunRow>('select * from runs where id = $1', [runId]);
  return r.rows[0];
}

/** After every step: count it, add tokens and cost, merge the checkpoint, set updated_at. */
export async function recordStep(
  db: Queryable,
  clock: Clock,
  runId: string,
  step: {
    tokensIn?: number;
    tokensOut?: number;
    costMusd?: number;
    checkpoint?: Record<string, unknown>;
  },
): Promise<void> {
  await db.query(
    `update runs set step_count = step_count + 1, tokens_in = tokens_in + $2, tokens_out = tokens_out + $3,
       cost_musd = cost_musd + $4, checkpoint = checkpoint || $5::jsonb, updated_at = $6 where id = $1`,
    [
      runId,
      step.tokensIn ?? 0,
      step.tokensOut ?? 0,
      step.costMusd ?? 0,
      JSON.stringify(step.checkpoint ?? {}),
      clock(),
    ],
  );
}

export async function mergeCheckpoint(
  db: Queryable,
  clock: Clock,
  runId: string,
  patch: Record<string, unknown>,
) {
  await db.query(
    `update runs set checkpoint = checkpoint || $2::jsonb, updated_at = $3 where id = $1`,
    [runId, JSON.stringify(patch), clock()],
  );
}

export async function setRunFields(
  db: Queryable,
  clock: Clock,
  runId: string,
  fields: Partial<Pick<RunRow, 'attempt_index' | 'revision_count'>>,
) {
  const sets: string[] = [];
  const vals: unknown[] = [runId];
  for (const [k, v] of Object.entries(fields)) {
    vals.push(v);
    sets.push(`${k} = $${vals.length}`);
  }
  vals.push(clock());
  sets.push(`updated_at = $${vals.length}`);
  await db.query(`update runs set ${sets.join(', ')} where id = $1`, vals);
}

export async function endRun(
  db: Queryable,
  clock: Clock,
  runId: string,
  status: RunStatus,
): Promise<void> {
  await db.query(`update runs set status = $2, ended_at = $3, updated_at = $3 where id = $1`, [
    runId,
    status,
    clock(),
  ]);
}

export interface EscalationDeps {
  db: Queryable;
  cp: ControlPlane;
  clock: Clock;
}

/** Escalate: an ESCALATION: comment, status awaiting_owner, and an escalation notification. */
export async function escalate(
  deps: EscalationDeps,
  ticket: { ticketId: string; businessId: string; title?: string },
  reason: string,
): Promise<void> {
  await deps.cp.addComment(ticket.ticketId, 'system', `ESCALATION: ${reason}`);
  await setTicketStatus(deps.db, deps.cp, deps.clock, ticket.ticketId, 'awaiting_owner');
  await insertNotification(deps.db, {
    businessId: ticket.businessId,
    kind: 'escalation',
    body: `${ticket.ticketId.slice(0, 8)} ${ticket.title ?? ''}: ${reason}`.trim(),
  });
}

/** Upserts message_reads with the newest comment ID, or the empty string when there are none. */
export async function recordRead(
  deps: { db: Queryable; clock: Clock },
  ticketId: string,
  actor: string,
  comments: { id: string }[],
): Promise<string> {
  const newest = comments.length ? comments[comments.length - 1].id : '';
  await deps.db.query(
    `insert into message_reads (ticket_id, actor, last_read_message_id, read_at) values ($1, $2, $3, $4)
     on conflict (ticket_id, actor) do update set last_read_message_id = $3, read_at = $4`,
    [ticketId, actor, newest, deps.clock()],
  );
  return newest;
}
