import type { Config } from '../config/loader.js';
import { modelAllowedFor } from '../config/check.js';
import type { DataClass, Effort } from '../config/schemas.js';
import type { Clock } from '../db/clock.js';
import type { Queryable } from '../db/pool.js';
import { errorCode } from '../errors.js';
import { render } from '../harness/template.js';
import type { CompleteResponse, LlmClient } from '../llmproxy/client.js';
import type { Purpose } from '../llmproxy/service.js';
import { readArtifact, type ArtifactRow } from './artifacts.js';
import { insertReview, type ReviewLevel, type Verdict } from './reviews.js';

/** Max output tokens of reviewer and pre-mortem calls. */
export const REVIEW_MAX_OUTPUT_TOKENS = 1500;

export interface ReviewDeps {
  db: Queryable;
  config: Config;
  clock: Clock;
  llm: LlmClient;
  dataDir: string;
}

export interface ReviewTarget {
  business: { id: string; slug: string };
  artifact: ArtifactRow;
  ticketType: string;
  /** The agent that owns the ticket type, whose rubric applies and whose spend the call is. */
  agent: string;
  dataClass: DataClass;
  dod: string;
  /** Content to review instead of the artifact file (planted items). */
  content?: string;
  /** Overrides for planted runs: actor auditor, purpose planted, no reviews row. */
  actor?: string;
  purpose?: Purpose;
  record?: boolean;
  /** The author vendor; defaults to the artifact's. Planted runs pass null. */
  authorVendor?: string | null;
  runId?: string | null;
  /** Called after every model call made for the review (run step accounting). */
  onCall?: (r: CompleteResponse | null) => Promise<void>;
}

export interface ReviewOutcome {
  verdict: Verdict;
  reasons: string[];
  confidence?: string | null;
  reviewer: string;
  reviewerVendor: string | null;
  parsed?: Record<string, unknown> | null;
}

const reasonsSchema = { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 5 };

export const L1_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'reasons', 'confidence'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    reasons: reasonsSchema,
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
};

const failureModes = {
  type: 'array',
  minItems: 3,
  maxItems: 3,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['what', 'likelihood'],
    properties: {
      what: { type: 'string' },
      likelihood: { type: 'string', enum: ['low', 'medium', 'high'] },
    },
  },
};

export const L3_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'reasons', 'failure_modes'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    reasons: reasonsSchema,
    failure_modes: failureModes,
  },
};

export const PREMORTEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['failure_modes', 'kill_criteria'],
  properties: {
    failure_modes: failureModes,
    kill_criteria: { type: 'array', items: { type: 'string' }, maxItems: 3 },
  },
};

/**
 * The reviewer selection rule: the first model in the order whose vendor differs from the
 * author's vendor and which the data-class rule allows. null when none qualifies.
 */
export function selectReviewer(
  config: Config,
  order: readonly string[],
  authorVendor: string | null,
  dataClass: DataClass,
): { model: string; vendor: string } | null {
  const catalog = config.catalog();
  for (const model of order) {
    const m = catalog.models[model];
    if (!m) continue;
    if (authorVendor && m.vendor === authorVendor) continue;
    if (!modelAllowedFor(catalog, model, dataClass)) continue;
    return { model, vendor: m.vendor };
  }
  return null;
}

/** The ticket type's rubric (rubrics/<ticket_type>.md, overlay rule), or a fallback line. */
export function rubricFor(
  config: Config,
  business: string,
  agent: string,
  ticketType: string,
): string {
  return (
    config.agentFile(business, agent, `rubrics/${ticketType}.md`) ??
    'The work does what the definition of done says, and nothing else.'
  );
}

/**
 * stripIdentity: removes lines that start with author:, agent:, model: or from: and
 * replaces every agent name, seat name, model ID and vendor name with [redacted].
 */
export function stripIdentity(config: Config, text: string): string {
  const catalog = config.catalog();
  const seats = config.seats();
  const names = new Set<string>(['engineer', 'growth', 'chief']);
  for (const [id, m] of Object.entries(catalog.models)) {
    names.add(id);
    names.add(m.vendor);
    names.add(m.openrouter_model);
  }
  for (const [name, s] of Object.entries(seats)) {
    names.add(name);
    names.add(s.vendor);
  }
  const kept = text
    .split('\n')
    .filter((l) => !/^\s*(author|agent|model|from):/i.test(l))
    .join('\n');
  const sorted = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
  const re = new RegExp(
    `(?<![A-Za-z0-9])(${sorted.map((n) => n.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})(?![A-Za-z0-9])`,
    'gi',
  );
  return kept.replace(re, '[redacted]');
}

async function callReviewer(
  deps: ReviewDeps,
  t: ReviewTarget,
  model: string,
  effort: Effort,
  purpose: Purpose,
  prompt: string,
  schema: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  let r: CompleteResponse;
  try {
    r = await deps.llm({
      business: t.business.slug,
      actor: t.actor ?? t.agent,
      purpose,
      ticket_type: t.ticketType,
      run_id: t.runId ?? null,
      model,
      effort,
      data_class: t.dataClass,
      messages: [{ role: 'user', content: prompt }],
      response_schema: schema,
      max_output_tokens: REVIEW_MAX_OUTPUT_TOKENS,
      session_id: t.runId ?? `review:${t.artifact.id}`,
    });
  } catch (e) {
    await t.onCall?.(null);
    if (errorCode(e) === 'provider_error') return null;
    throw e;
  }
  await t.onCall?.(r);
  return (r.parsed as Record<string, unknown> | null) ?? null;
}

async function record(
  deps: ReviewDeps,
  t: ReviewTarget,
  level: ReviewLevel,
  o: ReviewOutcome,
): Promise<ReviewOutcome> {
  if (t.record !== false)
    await insertReview(deps.db, {
      artifact: t.artifact,
      level,
      reviewer: o.reviewer,
      reviewerVendor: o.reviewerVendor,
      verdict: o.verdict,
      reasons: o.reasons,
      confidence: o.confidence ?? null,
    });
  return o;
}

/** The steps shared by L1 and L3 reviews. */
async function review(
  deps: ReviewDeps,
  t: ReviewTarget,
  level: 'L1' | 'L3',
): Promise<ReviewOutcome> {
  const roles = deps.config.catalog().roles;
  const authorVendor = t.authorVendor !== undefined ? t.authorVendor : t.artifact.author_vendor;
  const pick = selectReviewer(
    deps.config,
    level === 'L1' ? roles.l1_order : roles.l3_order,
    authorVendor,
    t.dataClass,
  );
  if (!pick)
    return record(deps, t, level, {
      verdict: 'fail',
      reasons: ['no_eligible_reviewer'],
      reviewer: 'none',
      reviewerVendor: null,
    });
  const base = { reviewer: pick.model, reviewerVendor: pick.vendor };
  const content = t.content ?? readArtifact(deps.dataDir, t.artifact).content;
  if (content.length > deps.config.platform().review_max_chars)
    return record(deps, t, level, { verdict: 'fail', reasons: ['artifact_too_large'], ...base });
  const vars = {
    rubric: rubricFor(deps.config, t.business.slug, t.agent, t.ticketType),
    dod: t.dod,
    artifact: level === 'L3' ? stripIdentity(deps.config, content) : content,
  };
  const prompt = render(
    deps.config.prompt(level === 'L1' ? 'l1_checker.md' : 'l3_review.md'),
    vars,
  );
  const purpose = t.purpose ?? (level === 'L1' ? 'l1' : 'l3');
  const effort = level === 'L1' ? roles.l1_effort : roles.l3_effort;
  const schema = level === 'L1' ? L1_SCHEMA : L3_SCHEMA;
  let parsed = await callReviewer(deps, t, pick.model, effort, purpose, prompt, schema);
  if (!parsed) parsed = await callReviewer(deps, t, pick.model, effort, purpose, prompt, schema);
  if (!parsed)
    return record(deps, t, level, {
      verdict: 'fail',
      reasons: ['checker_output_invalid'],
      ...base,
    });
  if (level === 'L1' && parsed.confidence === 'low') {
    const again = await callReviewer(deps, t, pick.model, 'medium', purpose, prompt, schema);
    if (again) parsed = again;
  }
  return record(deps, t, level, {
    verdict: parsed.verdict as Verdict,
    reasons: (parsed.reasons as string[]) ?? [],
    confidence: (parsed.confidence as string | undefined) ?? null,
    parsed,
    ...base,
  });
}

/** runL1: the cheap checker from a different vendor than the author. */
export const runL1 = (deps: ReviewDeps, t: ReviewTarget) => review(deps, t, 'L1');

/** runL3: the strong independent reviewer from a different vendor than the author. */
export const runL3 = (deps: ReviewDeps, t: ReviewTarget) => review(deps, t, 'L3');

/**
 * runPremortem: the first model in l3_order at premortem_effort, purpose premortem.
 * The text says nothing about who proposed it; stripIdentity runs before rendering.
 */
export async function runPremortem(
  deps: Omit<ReviewDeps, 'dataDir'>,
  business: string,
  text: string,
  opts: {
    actor?: string;
    purpose?: Purpose;
    runId?: string | null;
    onCall?: (r: CompleteResponse | null) => Promise<void>;
  } = {},
): Promise<{
  failure_modes: { what: string; likelihood: string }[];
  kill_criteria: string[];
} | null> {
  const roles = deps.config.catalog().roles;
  const model = roles.l3_order[0];
  const prompt = render(deps.config.prompt('premortem.md'), {
    proposal: stripIdentity(deps.config, text),
  });
  for (let i = 0; i < 2; i++) {
    let r: CompleteResponse;
    try {
      r = await deps.llm({
        business,
        actor: opts.actor ?? 'chief',
        purpose: opts.purpose ?? 'premortem',
        run_id: opts.runId ?? null,
        model,
        effort: roles.premortem_effort,
        data_class: 'none',
        messages: [{ role: 'user', content: prompt }],
        response_schema: PREMORTEM_SCHEMA,
        max_output_tokens: REVIEW_MAX_OUTPUT_TOKENS,
        session_id: opts.runId ?? `premortem:${business}`,
      });
    } catch (e) {
      await opts.onCall?.(null);
      if (errorCode(e) !== 'provider_error') throw e;
      continue;
    }
    await opts.onCall?.(r);
    if (r.parsed)
      return r.parsed as {
        failure_modes: { what: string; likelihood: string }[];
        kill_criteria: string[];
      };
  }
  return null;
}
