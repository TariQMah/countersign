import type { TicketStatus } from '../controlplane/port.js';
import type { WorkflowCtx } from '../harness/escalation.js';

/** What a workflow may report. Default: run succeeded, ticket done. */
export interface WorkflowResult {
  ticketStatus?: TicketStatus;
  summary?: string;
}

export type WorkflowFn = (ctx: WorkflowCtx) => Promise<WorkflowResult | void>;

/** The workflow registry: ticket type → function (ticket kind workflow). */
export const WORKFLOWS: Record<string, WorkflowFn> = {};

export function registerWorkflow(ticketType: string, fn: WorkflowFn): void {
  WORKFLOWS[ticketType] = fn;
}
