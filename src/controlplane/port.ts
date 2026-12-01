export type TicketStatus =
  'open' | 'in_progress' | 'in_review' | 'awaiting_owner' | 'done' | 'cancelled';

export const TICKET_STATUSES: readonly TicketStatus[] = [
  'open',
  'in_progress',
  'in_review',
  'awaiting_owner',
  'done',
  'cancelled',
];

export interface Ticket {
  id: string;
  title: string;
  body: string;
  agent: string;
  businessSlug: string;
}

export interface Comment {
  id: string;
  ticketId: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface ControlPlane {
  createTicket(input: {
    businessSlug: string;
    agent: string;
    title: string;
    body: string;
  }): Promise<Ticket>;
  getTicket(ticketId: string): Promise<Ticket>;
  /** Not closed, oldest first. */
  listAssignedTickets(businessSlug: string, agent: string): Promise<Ticket[]>;
  addComment(ticketId: string, author: string, body: string): Promise<Comment>;
  /** Oldest first. */
  listComments(ticketId: string): Promise<Comment[]>;
  mirrorStatus(ticketId: string, status: TicketStatus): Promise<void>;
}

/** Comments are stored as `[<author>] <body>`. A body with no prefix was written by the owner. */
export function encodeComment(author: string, body: string): string {
  return `[${author}] ${body}`;
}

export function decodeComment(stored: string): { author: string; body: string } {
  const m = /^\[([a-z][a-z0-9_-]*)\] ([\s\S]*)$/.exec(stored);
  if (!m) return { author: 'owner', body: stored };
  return { author: m[1], body: m[2] };
}
