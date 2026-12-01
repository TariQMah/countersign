import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { wordOverlap } from '../chief/instruction.js';
import { proposalCreate } from '../chief/proposals.js';
import type { Deps } from '../cli/deps.js';
import { errorCode } from '../errors.js';
import {
  createSpawn,
  getSpawn,
  runPilot,
  spawnContinue,
  spawnCounts,
  settingsFromType,
  type FanoutDeps,
} from '../fanout/index.js';
import { render } from '../harness/template.js';
import type { LlmClient } from '../llmproxy/client.js';
import { log } from '../log.js';
import { readArtifact, getArtifact } from '../review/artifacts.js';
import { EMAIL_PATTERN, PHONE_PATTERN } from '../review/checks/patterns.js';
import { globToRegExp } from '../review/glob.js';
import { callUtility, findUtility, noteCandidate } from '../warehouse/index.js';

/** What a tool call runs against: one seat run. */
export interface ToolRunContext {
  deps: Deps & { dataDir: string; llm: LlmClient };
  business: { id: string; slug: string };
  agent: string;
  runId: string;
  ticketId: string;
  ticketType: string;
  worktree: string;
}

const ASK_MAX_WORDS = 200;
const ASK_PARAGRAPHS = 5;

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (statSync(p).size < 1_000_000) out.push(p);
  }
  return out;
}

/** The ask counter of the run (runs.checkpoint.mcp.ask), incremented when below the limit. */
async function takeAsk(ctx: ToolRunContext): Promise<boolean> {
  const max = ctx.deps.config.platform().ask_max_per_run;
  const r = await ctx.deps.db.query(
    `update runs set checkpoint = jsonb_set(
       jsonb_set(checkpoint, '{mcp}', coalesce(checkpoint->'mcp', '{}'::jsonb)),
       '{mcp,ask}', to_jsonb(coalesce((checkpoint->'mcp'->>'ask')::int, 0) + 1))
     where id = $1 and coalesce((checkpoint->'mcp'->>'ask')::int, 0) < $2 returning id`,
    [ctx.runId, max],
  );
  return r.rows.length > 0;
}

async function ask(ctx: ToolRunContext, agent: string, question: string) {
  const { config } = ctx.deps;
  const tools = config.tools(ctx.business.slug, agent);
  if (!tools) return { error: `${agent} has no tools.yaml` };
  if (!(await takeAsk(ctx))) return { error: 'ask_limit' };
  const folder = config.path('businesses', ctx.business.slug);
  const globs = tools.ask.knowledge_globs.map(globToRegExp);
  const paragraphs = filesUnder(folder)
    .filter((p) => globs.some((g) => g.test(relative(folder, p))))
    .flatMap((p) => readFileSync(p, 'utf8').split(/\n\s*\n/))
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => ({ t, s: wordOverlap(t, question) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, ASK_PARAGRAPHS)
    .map((x) => x.t);
  const prompt = render(config.prompt('ask.md'), {
    agent,
    charter: config.agentFile(ctx.business.slug, agent, 'charter.md') ?? '',
    notes: config.businessFile(ctx.business.slug, `agents/${agent}/notes.md`) ?? '',
    knowledge: paragraphs.join('\n\n') || '(none)',
    question,
  });
  const r = await ctx.deps.llm({
    business: ctx.business.slug,
    actor: ctx.agent,
    purpose: 'ask',
    ticket_type: ctx.ticketType,
    run_id: ctx.runId,
    model: tools.ask.model,
    effort: tools.ask.effort,
    data_class: 'none',
    messages: [{ role: 'user', content: prompt }],
    response_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['answer'],
      properties: { answer: { type: 'string' } },
    },
    max_output_tokens: 400,
    session_id: `ask:${ctx.runId}`,
  });
  const answer = String((r.parsed as { answer?: string } | null)?.answer ?? r.content ?? '');
  return { answer: answer.split(/\s+/).filter(Boolean).slice(0, ASK_MAX_WORDS).join(' ') };
}

function fanoutDeps(ctx: ToolRunContext): FanoutDeps {
  return {
    db: ctx.deps.db,
    config: ctx.deps.config,
    clock: ctx.deps.clock,
    llm: ctx.deps.llm,
    dataDir: ctx.deps.dataDir,
  };
}

async function spawnBatch(
  ctx: ToolRunContext,
  brief: unknown,
  items: unknown,
  pending: Set<Promise<unknown>>,
) {
  if (!Array.isArray(items)) return { error: 'items must be an array' };
  for (const it of items) {
    const text = JSON.stringify((it as { input?: unknown })?.input ?? null);
    if (new RegExp(EMAIL_PATTERN.source).test(text) || new RegExp(PHONE_PATTERN.source).test(text))
      return { error: 'personal_data' };
  }
  const ticket = {
    id: ctx.ticketId,
    business: ctx.business,
    agent: ctx.agent,
    ticket_type: ctx.ticketType,
  };
  const settings = settingsFromType(ctx.deps.config, ticket, {
    worker: ctx.deps.config.platform().fanout.default_worker_escalation,
    checks: [],
    check_params: {},
  });
  const fd = fanoutDeps(ctx);
  const id = await createSpawn(fd, ticket, ctx.runId, brief, items as never, settings);
  const job = (async () => {
    try {
      await runPilot(fd, id);
      await spawnContinue(fd, id);
    } catch (e) {
      log.warn({ err: (e as Error).message, spawn: id }, 'spawn_batch stopped');
    }
  })();
  pending.add(job);
  void job.finally(() => pending.delete(job));
  return { spawn_run_id: id };
}

async function spawnStatus(ctx: ToolRunContext, id: string) {
  const s = await getSpawn(ctx.deps.db, id);
  if (s.ticket_id !== ctx.ticketId) return { error: 'not this ticket' };
  const out: Record<string, unknown> = {
    phase: s.phase,
    counts: await spawnCounts(ctx.deps.db, id),
  };
  if (s.phase === 'accepted' && s.batch_artifact_id) {
    const a = await getArtifact(ctx.deps.db, s.batch_artifact_id);
    const dir = join(ctx.worktree, '.fanout');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, readArtifact(ctx.deps.dataDir, a).content);
    out.path = `.fanout/${id}.jsonl`;
  }
  return out;
}

/** Dispatches one tool call. Errors become {error}. */
export async function callTool(
  ctx: ToolRunContext,
  name: string,
  input: Record<string, unknown>,
  pending: Set<Promise<unknown>> = new Set(),
): Promise<unknown> {
  try {
    switch (name) {
      case 'find_utility':
        return await findUtility(ctx.deps, String(input.query ?? ''), ctx.business.slug, ctx.runId);
      case 'call_utility':
        return await callUtility(ctx.deps, String(input.name ?? ''), input.input, {
          business: ctx.business.slug,
          actor: ctx.agent,
          ticketId: ctx.ticketId,
        });
      case 'note_candidate':
        return {
          ok: (
            await noteCandidate(ctx.deps, {
              name: String(input.name ?? ''),
              summary: String(input.summary ?? ''),
              path: String(input.path ?? ''),
              business: ctx.business.slug,
              agent: ctx.agent,
            })
          ).ok,
        };
      case 'ask':
        return await ask(ctx, String(input.agent ?? ''), String(input.question ?? ''));
      case 'propose': {
        const r = await proposalCreate(ctx.deps, {
          business: ctx.business.slug,
          actor: ctx.agent,
          proposal: input,
        });
        return { proposal_id: r.proposal_id, status: r.status };
      }
      case 'spawn_batch':
        return await spawnBatch(ctx, input.brief, input.items, pending);
      case 'spawn_status':
        return await spawnStatus(ctx, String(input.spawn_run_id ?? ''));
      default:
        return { error: `unknown tool ${name}` };
    }
  } catch (e) {
    return { error: errorCode(e), detail: (e as Error).message };
  }
}

export interface ToolServer {
  url: string;
  token: string;
  close(): Promise<void>;
  /** Background spawn runs started by spawn_batch. */
  pending: Set<Promise<unknown>>;
}

/**
 * The tool endpoint of one seat run: 127.0.0.1 on a random port, with a random token
 * valid for this run only. POST /tools/<name> with a JSON body.
 */
export async function startToolServer(ctx: ToolRunContext): Promise<ToolServer> {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  const pending = new Set<Promise<unknown>>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const auth = Buffer.from(String(req.headers.authorization ?? ''));
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
        return send(401, { error: 'unauthorized' });
      const m = /^\/tools\/([a-z_]+)$/.exec(req.url ?? '');
      if (req.method !== 'POST' || !m) return send(404, { error: 'not_found' });
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return send(400, { error: 'bad_json' });
      }
      send(200, await callTool(ctx, m[1], input, pending));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    token,
    pending,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
