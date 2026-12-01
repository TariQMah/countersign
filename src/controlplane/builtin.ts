import type { Db } from '../db/pool.js';
import { PlatformError } from '../errors.js';
import { PaperclipControlPlane } from './paperclip.js';
import {
  decodeComment,
  encodeComment,
  type Comment,
  type ControlPlane,
  type Ticket,
  type TicketStatus,
} from './port.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface TicketRow {
  id: string;
  title: string;
  body: string;
  agent: string;
  business_slug: string;
}

interface CommentRow {
  id: string;
  ticket_id: string;
  raw: string;
  created_at: Date;
}

function toTicket(r: TicketRow): Ticket {
  return { id: r.id, title: r.title, body: r.body, agent: r.agent, businessSlug: r.business_slug };
}

function toComment(r: CommentRow): Comment {
  return {
    id: r.id,
    ticketId: r.ticket_id,
    ...decodeComment(r.raw),
    createdAt: r.created_at.toISOString(),
  };
}

/**
 * A ControlPlane stored in the platform's own Postgres database (tables cp_tickets and
 * cp_comments). It needs nothing beyond DATABASE_URL, so a fresh install works without
 * Paperclip. The owner reads and comments on tickets with `countersign ticket list|show|comment`.
 */
export class BuiltinControlPlane implements ControlPlane {
  constructor(private readonly db: Db) {}

  async createTicket(input: {
    businessSlug: string;
    agent: string;
    title: string;
    body: string;
  }): Promise<Ticket> {
    const r = await this.db.query<TicketRow>(
      `insert into cp_tickets (business_slug, agent, title, body)
       values ($1, $2, $3, $4)
       returning id, title, body, agent, business_slug`,
      [input.businessSlug, input.agent, input.title, input.body],
    );
    return toTicket(r.rows[0]);
  }

  private async row(ticketId: string): Promise<TicketRow & { status: TicketStatus }> {
    const r = UUID.test(ticketId)
      ? await this.db.query<TicketRow & { status: TicketStatus }>(
          'select id, title, body, agent, business_slug, status from cp_tickets where id = $1',
          [ticketId],
        )
      : { rows: [] };
    if (!r.rows[0]) throw new PlatformError('not_found', `ticket ${ticketId} not found`);
    return r.rows[0];
  }

  async getTicket(ticketId: string): Promise<Ticket> {
    return toTicket(await this.row(ticketId));
  }

  async listAssignedTickets(businessSlug: string, agent: string): Promise<Ticket[]> {
    const r = await this.db.query<TicketRow>(
      `select id, title, body, agent, business_slug from cp_tickets
       where business_slug = $1 and agent = $2 and status not in ('done', 'cancelled')
       order by seq`,
      [businessSlug, agent],
    );
    return r.rows.map(toTicket);
  }

  private async store(ticketId: string, raw: string): Promise<Comment> {
    await this.row(ticketId);
    const r = await this.db.query<CommentRow>(
      `insert into cp_comments (ticket_id, raw) values ($1, $2)
       returning id, ticket_id, raw, created_at`,
      [ticketId, raw],
    );
    return toComment(r.rows[0]);
  }

  async addComment(ticketId: string, author: string, body: string): Promise<Comment> {
    return this.store(ticketId, encodeComment(author, body));
  }

  /** A comment from the owner: stored with no author prefix, as on Paperclip's own screen. */
  async addOwnerComment(ticketId: string, body: string): Promise<Comment> {
    return this.store(ticketId, body);
  }

  async listComments(ticketId: string): Promise<Comment[]> {
    await this.row(ticketId);
    const r = await this.db.query<CommentRow>(
      'select id, ticket_id, raw, created_at from cp_comments where ticket_id = $1 order by seq',
      [ticketId],
    );
    return r.rows.map(toComment);
  }

  async mirrorStatus(ticketId: string, status: TicketStatus): Promise<void> {
    await this.row(ticketId);
    await this.db.query(
      'update cp_tickets set status = $2, updated_at = clock_timestamp() where id = $1',
      [ticketId, status],
    );
  }

  /** Tickets of a business for the owner's list, newest first. */
  async list(
    businessSlug: string,
    o: { agent?: string; open?: boolean; limit?: number } = {},
  ): Promise<(Ticket & { status: TicketStatus; createdAt: string })[]> {
    const r = await this.db.query<TicketRow & { status: TicketStatus; created_at: Date }>(
      `select id, title, body, agent, business_slug, status, created_at from cp_tickets
       where business_slug = $1
         and ($2::text is null or agent = $2)
         and (not $3 or status not in ('done', 'cancelled'))
       order by seq desc limit $4`,
      [businessSlug, o.agent ?? null, o.open ?? false, o.limit ?? 50],
    );
    return r.rows.map((x) => ({
      ...toTicket(x),
      status: x.status,
      createdAt: x.created_at.toISOString(),
    }));
  }

  /** The stored status of one ticket. */
  async statusOf(ticketId: string): Promise<TicketStatus> {
    return (await this.row(ticketId)).status;
  }
}

/**
 * Picks the control plane from the environment: Paperclip when CONTROL_PLANE_URL is set,
 * otherwise the built-in one in the platform database.
 */
export function controlPlaneFromEnv(db: () => Db, env = process.env): ControlPlane {
  if (env.CONTROL_PLANE_URL)
    return new PaperclipControlPlane({
      baseUrl: env.CONTROL_PLANE_URL,
      apiKey: env.CONTROL_PLANE_API_KEY || undefined,
    });
  return new BuiltinControlPlane(db());
}
