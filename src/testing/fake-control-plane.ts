import { randomUUID } from 'node:crypto';
import { PlatformError } from '../errors.js';
import {
  decodeComment,
  encodeComment,
  type Comment,
  type ControlPlane,
  type Ticket,
  type TicketStatus,
} from '../controlplane/port.js';

interface StoredTicket extends Ticket {
  status: TicketStatus;
  seq: number;
}
interface StoredComment {
  id: string;
  ticketId: string;
  raw: string;
  createdAt: string;
  seq: number;
}

/** In-memory ControlPlane for tests. */
export class FakeControlPlane implements ControlPlane {
  readonly tickets = new Map<string, StoredTicket>();
  readonly comments: StoredComment[] = [];
  private seq = 0;

  private stamp(): string {
    return new Date(Date.UTC(2026, 0, 1) + ++this.seq * 1000).toISOString();
  }

  async createTicket(input: {
    businessSlug: string;
    agent: string;
    title: string;
    body: string;
  }): Promise<Ticket> {
    const t: StoredTicket = { id: randomUUID(), ...input, status: 'open', seq: ++this.seq };
    this.tickets.set(t.id, t);
    return this.view(t);
  }

  private view(t: StoredTicket): Ticket {
    return { id: t.id, title: t.title, body: t.body, agent: t.agent, businessSlug: t.businessSlug };
  }

  private get(ticketId: string): StoredTicket {
    const t = this.tickets.get(ticketId);
    if (!t) throw new PlatformError('not_found', `ticket ${ticketId} not found`);
    return t;
  }

  async getTicket(ticketId: string): Promise<Ticket> {
    return this.view(this.get(ticketId));
  }

  async listAssignedTickets(businessSlug: string, agent: string): Promise<Ticket[]> {
    return [...this.tickets.values()]
      .filter((t) => t.businessSlug === businessSlug && t.agent === agent)
      .filter((t) => t.status !== 'done' && t.status !== 'cancelled')
      .sort((a, b) => a.seq - b.seq)
      .map((t) => this.view(t));
  }

  private store(ticketId: string, raw: string): Comment {
    this.get(ticketId);
    const c: StoredComment = {
      id: randomUUID(),
      ticketId,
      raw,
      createdAt: this.stamp(),
      seq: this.seq,
    };
    this.comments.push(c);
    return { id: c.id, ticketId, ...decodeComment(raw), createdAt: c.createdAt };
  }

  async addComment(ticketId: string, author: string, body: string): Promise<Comment> {
    return this.store(ticketId, encodeComment(author, body));
  }

  /** Adds a comment the way the owner would on the control plane's screen. */
  async addOwnerComment(ticketId: string, body: string): Promise<Comment> {
    return this.store(ticketId, body);
  }

  async listComments(ticketId: string): Promise<Comment[]> {
    this.get(ticketId);
    return this.comments
      .filter((c) => c.ticketId === ticketId)
      .sort((a, b) => a.seq - b.seq)
      .map((c) => ({ id: c.id, ticketId, ...decodeComment(c.raw), createdAt: c.createdAt }));
  }

  async mirrorStatus(ticketId: string, status: TicketStatus): Promise<void> {
    this.get(ticketId).status = status;
  }

  /** The mirrored status, for assertions. */
  statusOf(ticketId: string): TicketStatus {
    return this.get(ticketId).status;
  }
}
