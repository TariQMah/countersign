import type { Config } from '../config/loader.js';
import type { ControlPlane, Ticket, TicketStatus } from '../controlplane/port.js';
import type { Queryable } from '../db/pool.js';
import type { Clock } from '../db/clock.js';
import { buildFrontMatter } from './frontmatter.js';

export interface PlatformTicketInput {
  business: string;
  agent: string;
  type: string;
  title: string;
  dod?: string | null;
  repo?: string | null;
  goal?: string | null;
  params?: Record<string, unknown> | null;
  text?: string | null;
}

/** The one function all code uses to create a ticket. */
export async function createPlatformTicket(
  cp: ControlPlane,
  input: PlatformTicketInput,
): Promise<Ticket> {
  const block = buildFrontMatter({
    type: input.type,
    repo: input.repo,
    goal: input.goal ?? 'business',
    dod: input.dod || input.title,
    params: input.params,
  });
  const body = input.text ? `${block}\n${input.text}` : block;
  return cp.createTicket({
    businessSlug: input.business,
    agent: input.agent,
    title: input.title,
    body,
  });
}

/** Changes ticket_meta.status (the source of truth), sets updated_at and mirrors it. */
export async function setTicketStatus(
  db: Queryable,
  cp: ControlPlane,
  clock: Clock,
  ticketId: string,
  status: TicketStatus,
  extra: { bumpBounce?: boolean } = {},
): Promise<void> {
  await db.query(
    `update ticket_meta set status = $2, updated_at = $3, bounce_count = bounce_count + $4 where ticket_id = $1`,
    [ticketId, status, clock(), extra.bumpBounce ? 1 : 0],
  );
  await cp.mirrorStatus(ticketId, status);
}

export type { Config };
