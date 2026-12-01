import { PlatformError } from '../errors.js';
import {
  decodeComment,
  encodeComment,
  type Comment,
  type ControlPlane,
  type Ticket,
  type TicketStatus,
} from './port.js';

/** ticket_status → Paperclip issue status. See docs/guides/paperclip.md. */
export const PAPERCLIP_STATUS: Record<TicketStatus, string> = {
  open: 'todo',
  in_progress: 'in_progress',
  in_review: 'in_review',
  awaiting_owner: 'blocked',
  done: 'done',
  cancelled: 'cancelled',
};

const NOT_CLOSED = 'backlog,todo,in_progress,in_review,blocked';
const PAGE = 100;

interface PcIssue {
  id: string;
  companyId: string;
  title: string;
  description: string | null;
  status: string;
  assigneeAgentId: string | null;
  createdAt: string;
}
interface PcComment {
  id: string;
  issueId?: string;
  body: string;
  createdAt: string;
}
interface Named {
  id: string;
  name: string;
}

export interface PaperclipOptions {
  baseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

export class PaperclipControlPlane implements ControlPlane {
  private readonly api: string;
  private readonly fetchFn: typeof fetch;
  private companies: Named[] | null = null;
  private readonly agents = new Map<string, Named[]>();

  constructor(private readonly opts: PaperclipOptions) {
    this.api = opts.baseUrl.replace(/\/+$/, '') + '/api';
    this.fetchFn = opts.fetch ?? fetch;
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.opts.apiKey) headers.authorization = `Bearer ${this.opts.apiKey}`;
    const res = await this.fetchFn(this.api + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 404) throw new PlatformError('not_found', `${method} ${path}: not found`);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new PlatformError(
        'control_plane_error',
        `${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`,
      );
    }
    return (await res.json()) as T;
  }

  private async companyList(refresh = false): Promise<Named[]> {
    if (!this.companies || refresh) this.companies = await this.req<Named[]>('GET', '/companies');
    return this.companies;
  }

  private async companyId(businessSlug: string): Promise<string> {
    let c = (await this.companyList()).find((x) => x.name === businessSlug);
    if (!c) c = (await this.companyList(true)).find((x) => x.name === businessSlug);
    if (!c) throw new PlatformError('not_found', `no control plane company named ${businessSlug}`);
    return c.id;
  }

  private async companySlug(companyId: string): Promise<string> {
    let c = (await this.companyList()).find((x) => x.id === companyId);
    if (!c) c = (await this.companyList(true)).find((x) => x.id === companyId);
    if (!c) throw new PlatformError('not_found', `unknown control plane company ${companyId}`);
    return c.name;
  }

  private async agentList(companyId: string, refresh = false): Promise<Named[]> {
    let list = this.agents.get(companyId);
    if (!list || refresh) {
      list = await this.req<Named[]>('GET', `/companies/${companyId}/agents`);
      this.agents.set(companyId, list);
    }
    return list;
  }

  private async agentId(companyId: string, agent: string): Promise<string> {
    let a = (await this.agentList(companyId)).find((x) => x.name === agent);
    if (!a) a = (await this.agentList(companyId, true)).find((x) => x.name === agent);
    if (!a) throw new PlatformError('not_found', `no control plane agent named ${agent}`);
    return a.id;
  }

  private async agentName(companyId: string, agentId: string | null): Promise<string> {
    if (!agentId) return '';
    let a = (await this.agentList(companyId)).find((x) => x.id === agentId);
    if (!a) a = (await this.agentList(companyId, true)).find((x) => x.id === agentId);
    return a?.name ?? '';
  }

  private async toTicket(i: PcIssue): Promise<Ticket> {
    return {
      id: i.id,
      title: i.title,
      body: i.description ?? '',
      agent: await this.agentName(i.companyId, i.assigneeAgentId),
      businessSlug: await this.companySlug(i.companyId),
    };
  }

  async createTicket(input: {
    businessSlug: string;
    agent: string;
    title: string;
    body: string;
  }): Promise<Ticket> {
    const companyId = await this.companyId(input.businessSlug);
    const assigneeAgentId = await this.agentId(companyId, input.agent);
    const issue = await this.req<PcIssue>('POST', `/companies/${companyId}/issues`, {
      title: input.title,
      description: input.body,
      assigneeAgentId,
      status: 'todo',
    });
    return this.toTicket(issue);
  }

  async getTicket(ticketId: string): Promise<Ticket> {
    return this.toTicket(await this.req<PcIssue>('GET', `/issues/${encodeURIComponent(ticketId)}`));
  }

  async listAssignedTickets(businessSlug: string, agent: string): Promise<Ticket[]> {
    const companyId = await this.companyId(businessSlug);
    const agentId = await this.agentId(companyId, agent);
    const all: PcIssue[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await this.req<PcIssue[]>(
        'GET',
        `/companies/${companyId}/issues?assigneeAgentId=${agentId}&status=${NOT_CLOSED}&limit=${PAGE}&offset=${offset}`,
      );
      all.push(...page);
      if (page.length < PAGE) break;
    }
    const open = all
      .filter(
        (i) => i.assigneeAgentId === agentId && i.status !== 'done' && i.status !== 'cancelled',
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return Promise.all(open.map((i) => this.toTicket(i)));
  }

  async addComment(ticketId: string, author: string, body: string): Promise<Comment> {
    const c = await this.req<PcComment>(
      'POST',
      `/issues/${encodeURIComponent(ticketId)}/comments`,
      {
        body: encodeComment(author, body),
      },
    );
    return { id: c.id, ticketId, ...decodeComment(c.body), createdAt: c.createdAt };
  }

  async listComments(ticketId: string): Promise<Comment[]> {
    const list = await this.req<PcComment[]>(
      'GET',
      `/issues/${encodeURIComponent(ticketId)}/comments`,
    );
    return list
      .map((c) => ({ id: c.id, ticketId, ...decodeComment(c.body), createdAt: c.createdAt }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async mirrorStatus(ticketId: string, status: TicketStatus): Promise<void> {
    const target = PAPERCLIP_STATUS[status];
    if (!target) return;
    await this.req('PATCH', `/issues/${encodeURIComponent(ticketId)}`, { status: target });
  }
}
