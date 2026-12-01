/**
 * The prompt template and response schema of each named model call, by ticket type and call
 * name. Workflows read their call from here, and so do the bake-off, replays and
 * the optimizer, so a call is rendered the same way everywhere.
 */
export interface CallSpec {
  prompt_file: string;
  response_schema: Record<string, unknown>;
  /**
   * What the ticket type's checks read from an answer, as the workflow passes it. Without
   * it, the checks read the answer as JSON text.
   */
  checked?: (
    parsed: unknown,
    vars: Record<string, unknown>,
    ctx: { config: import('../config/loader.js').Config; business: string },
  ) => { text: string; extra?: Record<string, unknown> };
}

export const CALL_SPECS: Record<string, Record<string, CallSpec>> = {};

export function registerCallSpec(ticketType: string, call: string, spec: CallSpec): void {
  CALL_SPECS[ticketType] = { ...(CALL_SPECS[ticketType] ?? {}), [call]: spec };
}

export function callSpec(ticketType: string, call: string): CallSpec | undefined {
  return CALL_SPECS[ticketType]?.[call];
}
