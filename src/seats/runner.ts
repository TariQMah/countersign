import type { SeatConfig } from '../config/schemas.js';
import { restrictedEnv, runProc } from '../harness/proc.js';

export interface SeatResult {
  exitCode: number;
  output: string;
  wallSeconds: number;
  tokensIn: number;
  tokensOut: number;
  capped: boolean;
  timedOut: boolean;
}

/** Token counts from the last usage record in a seat's JSON Lines output, or 0. */
export function lastUsage(output: string): { in: number; out: number } {
  let found = { in: 0, out: 0 };
  for (const line of output.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let v: unknown;
    try {
      v = JSON.parse(t);
    } catch {
      continue;
    }
    const u = findUsage(v);
    if (u) found = u;
  }
  return found;
}

function findUsage(v: unknown, depth = 0): { in: number; out: number } | null {
  if (!v || typeof v !== 'object' || depth > 4) return null;
  const o = v as Record<string, unknown>;
  if (o.usage && typeof o.usage === 'object') {
    const u = o.usage as Record<string, unknown>;
    const i = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
    const out = Number(u.output_tokens ?? u.completion_tokens ?? 0);
    if (Number.isFinite(i) && Number.isFinite(out)) return { in: i, out };
  }
  for (const val of Object.values(o)) {
    const r = findUsage(val, depth + 1);
    if (r) return r;
  }
  return null;
}

/** Starts a seat with a restricted environment and the prompt on stdin. */
export async function runSeat(
  seat: SeatConfig,
  input: { worktree: string; effort: string; prompt: string; vars?: Record<string, string> },
): Promise<SeatResult> {
  const vars: Record<string, string> = {
    worktree: input.worktree,
    effort: input.effort,
    ...(input.vars ?? {}),
  };
  const fill = (s: string) => s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k] : m));
  const [cmd, ...rest] = seat.command.map(fill);
  const args = [...rest];
  if (seat.mcp_args.length) {
    // MCP args go before the trailing '-' (prompt from stdin) when there is one.
    const extra = seat.mcp_args.map(fill);
    const dash = args.lastIndexOf('-');
    if (dash >= 0) args.splice(dash, 0, ...extra);
    else args.push(...extra);
  }

  const isClaude = seat.vendor === 'anthropic';
  const env = restrictedEnv({
    CODEX_HOME: process.env.CODEX_HOME ?? '',
    ...(isClaude ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? '' } : {}),
  });
  const r = await runProc(cmd, args, {
    cwd: input.worktree,
    env,
    input: input.prompt,
    timeoutSeconds: seat.timeout_seconds,
  });
  const usage = lastUsage(r.output);
  const lower = r.output.toLowerCase();
  return {
    exitCode: r.code,
    output: r.output,
    wallSeconds: Math.round(r.ms / 1000),
    tokensIn: usage.in,
    tokensOut: usage.out,
    capped: seat.cap_patterns.some((p) => lower.includes(p.toLowerCase())),
    timedOut: r.timedOut,
  };
}
