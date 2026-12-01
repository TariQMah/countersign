import { Ajv } from 'ajv';
import { CAPPED_PURPOSES, cappedSpend } from '../audit/cap.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config/loader.js';
import { modelAllowedFor } from '../config/check.js';
import { DATA_CLASSES, EFFORTS, type Effort } from '../config/schemas.js';
import type { Clock } from '../db/clock.js';
import type { Db, Queryable } from '../db/pool.js';
import { log } from '../log.js';
import { insertNotification } from '../notifier/notify.js';
import { callCost, type Usage } from './cost.js';

export const PURPOSES = [
  'work',
  'l1',
  'l2',
  'l3',
  'premortem',
  'worker',
  'ask',
  'audit',
  'planted',
  'replay',
  'optimizer',
  'shadow',
  'bakeoff',
] as const;
export type Purpose = (typeof PURPOSES)[number];

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const UPSTREAM_TIMEOUT_MS = 120_000;

const messageSchema = z
  .object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.union([z.string(), z.array(z.unknown())]),
  })
  .passthrough();

export const completeRequestSchema = z.object({
  business: z.string().min(1),
  actor: z.string().min(1),
  purpose: z.enum(PURPOSES),
  ticket_type: z.string().nullish(),
  run_id: z.string().uuid().nullish(),
  model: z.string().min(1),
  effort: z.enum(EFFORTS),
  data_class: z.enum(DATA_CLASSES),
  messages: z.array(messageSchema).min(1),
  response_schema: z.record(z.string(), z.unknown()).nullish(),
  max_output_tokens: z.number().int().positive(),
  session_id: z.string().min(1),
});
export type CompleteRequest = z.infer<typeof completeRequestSchema>;

export interface CompleteResponse {
  content: string;
  parsed: unknown;
  usage: Usage;
  cost_musd: number;
  provider: string;
}

export interface LlmProxyDeps {
  db: Db;
  config: Config;
  clock: Clock;
  apiKey: string;
  /** OpenRouter chat completions URL; tests point it at FakeLlm through LLM_UPSTREAM_URL. */
  upstreamUrl?: string;
  fetch?: typeof fetch;
  /** Extra steps after the ceiling check (the audit and tuning cap). */
  extraChecks?: ((
    db: Queryable,
    req: CompleteRequest,
    businessId: string,
  ) => Promise<ProxyError | null>)[];
}

export interface ProxyError {
  status: number;
  error: string;
  detail: string;
}

const AUDITOR = 'auditor';
const SYSTEM = 'system';

/** Effort mapping: none disables reasoning; max asks for the highest level the model accepts. */
export function reasoningParam(effort: Effort): { effort: string } {
  return { effort };
}

function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function yyyymm(now: Date): string {
  return now.toISOString().slice(0, 7);
}

interface Level {
  level: 'business' | 'team' | 'agent';
  id: string;
  ceiling: number;
  spent: number;
}

/** Month-to-date spend at each level that applies to this actor. */
async function levels(
  db: Queryable,
  businessId: string,
  actor: string,
  now: Date,
): Promise<Level[]> {
  const since = monthStart(now);
  const b = await db.query(
    `select b.id, b.monthly_ceiling_musd as ceiling,
       coalesce((select sum(cost_musd) from llm_calls where business_id = b.id and created_at >= $2), 0)::bigint as spent
     from businesses b where b.id = $1`,
    [businessId, since],
  );
  const out: Level[] = [
    { level: 'business', id: b.rows[0].id, ceiling: b.rows[0].ceiling, spent: b.rows[0].spent },
  ];
  const a = await db.query(
    `select a.id, a.team_id, a.monthly_ceiling_musd as ceiling,
       coalesce((select sum(cost_musd) from llm_calls where business_id = a.business_id and actor = a.slug and created_at >= $3), 0)::bigint as spent
     from agents a where a.business_id = $1 and a.slug = $2`,
    [businessId, actor, since],
  );
  if (a.rows[0]) {
    const t = await db.query(
      `select t.id, t.monthly_ceiling_musd as ceiling,
         coalesce((select sum(c.cost_musd) from llm_calls c join agents ag on ag.slug = c.actor and ag.business_id = c.business_id
                   where ag.team_id = t.id and c.created_at >= $2), 0)::bigint as spent
       from teams t where t.id = $1`,
      [a.rows[0].team_id, since],
    );
    out.push({
      level: 'team',
      id: t.rows[0].id,
      ceiling: t.rows[0].ceiling,
      spent: t.rows[0].spent,
    });
    out.push({
      level: 'agent',
      id: a.rows[0].id,
      ceiling: a.rows[0].ceiling,
      spent: a.rows[0].spent,
    });
  }
  return out;
}

const TABLE: Record<Level['level'], string> = {
  business: 'businesses',
  team: 'teams',
  agent: 'agents',
};

/** The proxy's step order, stopping at the first that fails. Exposed for tests and the in-process client. */
export async function handleComplete(
  deps: LlmProxyDeps,
  req: CompleteRequest,
): Promise<CompleteResponse | ProxyError> {
  const { db, config, clock } = deps;
  const catalog = config.catalog();
  const model = catalog.models[req.model];

  // 1. Unknown references.
  const biz = await db.query('select id, paused from businesses where slug = $1', [req.business]);
  if (!model || !biz.rows[0])
    return {
      status: 422,
      error: 'unknown_reference',
      detail: !model ? `unknown model ${req.model}` : `unknown business ${req.business}`,
    };
  const businessId: string = biz.rows[0].id;
  const agent = await db.query(
    `select a.paused, t.paused as team_paused from agents a join teams t on t.id = a.team_id
     where a.business_id = $1 and a.slug = $2`,
    [businessId, req.actor],
  );
  const isAgent = Boolean(agent.rows[0]);
  if (!isAgent && req.actor !== AUDITOR && req.actor !== SYSTEM)
    return { status: 422, error: 'unknown_reference', detail: `unknown actor ${req.actor}` };

  // 2. Paused.
  if (biz.rows[0].paused || (isAgent && (agent.rows[0].paused || agent.rows[0].team_paused)))
    return { status: 403, error: 'paused', detail: 'the business, team or agent is paused' };

  // 3. Data class.
  if (!modelAllowedFor(catalog, req.model, req.data_class))
    return {
      status: 422,
      error: 'data_class_refused',
      detail: `${req.model} may not receive ${req.data_class} data`,
    };

  // 4. Ceilings.
  const now = clock();
  const lv = await levels(db, businessId, req.actor, now);
  const over = lv.filter((l) => l.spent >= l.ceiling);
  if (over.length) {
    for (const l of over) {
      await db.query(`update ${TABLE[l.level]} set paused = true where id = $1`, [l.id]);
      await insertNotification(db, {
        businessId,
        kind: 'ceiling',
        body: `${l.level} ceiling reached for ${req.business}${l.level === 'business' ? '' : ` (${l.level === 'agent' ? req.actor : 'team'})`}: spent ${l.spent} of ${l.ceiling} micro-dollars this month. Paused.`,
        dedupeKey: `ceiling:${l.level}:${l.id}:${yyyymm(now)}`,
      });
    }
    return {
      status: 402,
      error: 'ceiling_reached',
      detail: `${over.map((l) => l.level).join(', ')} ceiling reached`,
    };
  }
  // 4b. The audit and tuning cap: refuses capped purposes; pauses nothing.
  if (CAPPED_PURPOSES.includes(req.purpose)) {
    const cap = config.business(req.business).audit_tuning_monthly_cap_musd;
    if ((await cappedSpend(db, businessId, now)) >= cap)
      return {
        status: 402,
        error: 'audit_cap_reached',
        detail: `the audit and tuning cap of ${cap} micro-dollars is reached this month`,
      };
  }
  for (const check of deps.extraChecks ?? []) {
    const refusal = await check(db, req, businessId);
    if (refusal) return refusal;
  }

  // 5. Send upstream.
  const body: Record<string, unknown> = {
    model: model.openrouter_model,
    messages: req.messages,
    provider: { order: [model.provider_pin], allow_fallbacks: false },
    reasoning: reasoningParam(req.effort),
    max_tokens: req.max_output_tokens,
    session_id: req.session_id,
    usage: { include: true },
  };
  if (req.response_schema)
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: 'response', strict: true, schema: upstreamSchema(req.response_schema) },
    };
  const fail = async (errorCode: string) => {
    await db.query(
      `insert into llm_calls (run_id, business_id, actor, purpose, ticket_type, model, vendor, provider, effort, data_class,
         tokens_in, tokens_cached, tokens_out, tokens_reasoning, cost_musd, session_id, ok, error_code, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,0,0,0,0,$11,false,$12,$13)`,
      [
        req.run_id ?? null,
        businessId,
        req.actor,
        req.purpose,
        req.ticket_type ?? null,
        req.model,
        model.vendor,
        model.provider_pin,
        req.effort,
        req.data_class,
        req.session_id,
        errorCode,
        now,
      ],
    );
  };
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(deps.upstreamUrl ?? OPENROUTER_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${deps.apiKey}`,
        'x-title': 'countersign',
        // Read by FakeLlm in tests; ignored by OpenRouter.
        'x-platform-purpose': req.purpose,
        'x-platform-ticket-type': req.ticket_type ?? '',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (e) {
    // 6. No response in 120 seconds (or a network error): no retry, no provider switch.
    await fail((e as Error).name === 'TimeoutError' ? 'timeout' : 'network');
    return { status: 503, error: 'provider_error', detail: 'no response from the provider' };
  }
  if (res.status === 429 || res.status >= 500) {
    await fail(`upstream_${res.status}`);
    return { status: 503, error: 'provider_error', detail: `provider returned HTTP ${res.status}` };
  }
  let data: {
    choices?: { message?: { content?: string | null } }[];
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
      completion_tokens_details?: { reasoning_tokens?: number };
    };
    provider?: string;
    error?: { message?: string };
  };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    await fail('bad_upstream_body');
    return { status: 503, error: 'provider_error', detail: 'provider returned an unreadable body' };
  }
  if (!res.ok) {
    await fail(`upstream_${res.status}`);
    return { status: 502, error: 'upstream_error', detail: `provider returned HTTP ${res.status}` };
  }

  // 7. Success.
  const u = data.usage ?? {};
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  const reasoning = u.completion_tokens_details?.reasoning_tokens ?? 0;
  const usage: Usage = {
    in: Math.max(0, (u.prompt_tokens ?? 0) - cached),
    cached,
    out: Math.max(0, (u.completion_tokens ?? 0) - reasoning),
    reasoning,
  };
  const cost = callCost(model, usage, now);
  const content = data.choices?.[0]?.message?.content ?? '';
  const provider = data.provider ?? model.provider_pin;
  let parsed: unknown = null;
  if (req.response_schema) {
    try {
      const v = JSON.parse(content);
      const ajv = new Ajv({ strict: false, allErrors: false });
      parsed = ajv.validate(req.response_schema, v) ? v : null;
    } catch {
      parsed = null;
    }
  }
  await db.query(
    `insert into llm_calls (run_id, business_id, actor, purpose, ticket_type, model, vendor, provider, effort, data_class,
       tokens_in, tokens_cached, tokens_out, tokens_reasoning, cost_musd, session_id, ok, error_code, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,true,null,$17)`,
    [
      req.run_id ?? null,
      businessId,
      req.actor,
      req.purpose,
      req.ticket_type ?? null,
      req.model,
      model.vendor,
      provider,
      req.effort,
      req.data_class,
      usage.in,
      usage.cached,
      usage.out,
      usage.reasoning,
      cost,
      req.session_id,
      now,
    ],
  );

  // 8. 80% warnings, once a month per level.
  for (const l of await levels(db, businessId, req.actor, now)) {
    if (l.ceiling > 0 && l.spent * 10 >= l.ceiling * 8)
      await insertNotification(db, {
        businessId,
        kind: 'ceiling_warning',
        body: `${l.level} spend for ${req.business}${l.level === 'agent' ? ` (${req.actor})` : ''} is at ${Math.floor((l.spent * 100) / l.ceiling)}% of its monthly ceiling.`,
        dedupeKey: `warn80:${l.level}:${l.id}:${yyyymm(now)}`,
      });
  }
  log.info(
    { model: req.model, purpose: req.purpose, actor: req.actor, cost_musd: cost, provider },
    'llm call',
  );
  return { content, parsed, usage, cost_musd: cost, provider };
}

/**
 * The schema sent upstream. Strict structured outputs reject string length keywords on some
 * providers, so minLength and maxLength are removed there; ajv still validates the full schema.
 */
export function upstreamSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(upstreamSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === 'minLength' || k === 'maxLength') continue;
    out[k] = upstreamSchema(v);
  }
  return out;
}

export function isProxyError(r: CompleteResponse | ProxyError): r is ProxyError {
  return 'error' in r && typeof (r as ProxyError).status === 'number';
}

/** The llm-proxy service: POST /v1/complete and GET /healthz. */
export function buildLlmProxy(deps: LlmProxyDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });
  app.get('/healthz', async () => ({ ok: true }));
  app.post('/v1/complete', async (request, reply) => {
    const parsed = completeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      return reply
        .code(400)
        .send({ error: 'bad_request', detail: `${i.path.join('.')}: ${i.message}` });
    }
    try {
      const r = await handleComplete(deps, parsed.data);
      if (isProxyError(r)) return reply.code(r.status).send({ error: r.error, detail: r.detail });
      return r;
    } catch (e) {
      log.error({ err: (e as Error).message }, 'llm-proxy error');
      return reply.code(500).send({ error: 'internal_error', detail: (e as Error).message });
    }
  });
  return app;
}
