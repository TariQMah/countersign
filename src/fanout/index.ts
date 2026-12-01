import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config/loader.js';
import type { DataClass } from '../config/schemas.js';
import type { Clock } from '../db/clock.js';
import type { Db } from '../db/pool.js';
import { PlatformError, errorCode } from '../errors.js';
import { businessForChecks, type ModelStep } from '../harness/escalation.js';
import { recordStep } from '../harness/records.js';
import { render } from '../harness/template.js';
import type { LlmClient } from '../llmproxy/client.js';
import { saveArtifact, type ArtifactRow } from '../review/artifacts.js';
import { runChecks } from '../review/checks/index.js';
import { insertReview, recordL2 } from '../review/reviews.js';

// ---- briefs and items ---------------------------------------------------------------------

const example = z
  .object({ input: z.unknown(), output: z.unknown(), why: z.string().min(1) })
  .strict();
export const briefSchema = z
  .object({
    task: z.string().min(1),
    output_schema: z.record(z.string(), z.unknown()),
    checked_field: z.string().min(1).optional(),
    good_examples: z.array(example).length(3, 'a brief has exactly 3 good examples'),
    bad_examples: z.array(example).length(2, 'a brief has exactly 2 bad examples'),
    rubric: z.string().min(1),
    /** Reasons from flagged items, added by spawnRerun. */
    avoid: z.array(z.string()).optional(),
  })
  .strict();
export type Brief = z.infer<typeof briefSchema>;
export interface Item {
  item_key: string;
  input: unknown;
}

export type Phase =
  'pilot' | 'pilot_reviewed' | 'running' | 'awaiting_review' | 'accepted' | 'rejected';

/** Fixed when a spawn run starts: who works, what checks run, how big the sample is. */
export interface SpawnSettings {
  worker: ModelStep[];
  worker_max_output_tokens: number;
  checks: string[];
  check_params: Record<string, unknown>;
  sensitive: boolean;
  data_class: DataClass;
  /** The agent whose L2 review this is (the ticket's agent). */
  agent: string;
  business_slug: string;
}

export interface FanoutDeps {
  db: Db;
  config: Config;
  clock: Clock;
  llm: LlmClient;
  dataDir: string;
  /** Called on every phase change (observability, tests). */
  onPhase?: (spawnRunId: string, phase: Phase) => void;
}

export interface SpawnTicket {
  id: string;
  business: { id: string; slug: string };
  agent: string;
  ticket_type: string;
}

const L2_MAX_OUTPUT_TOKENS = 2000;
const WORKER_DEFAULT_MAX_TOKENS = 1200;
const L2_SAMPLE_CHUNK = 20;
const ITEMS_PER_STEP = 50;

/** The worker list and checks of a ticket type (calls.worker, checks). */
export function settingsFromType(
  config: Config,
  ticket: SpawnTicket,
  override?: Partial<SpawnSettings>,
): SpawnSettings {
  const t = config.agentModels(ticket.business.slug, ticket.agent)[ticket.ticket_type];
  const worker = t?.calls?.worker;
  return {
    worker: (worker?.escalation as ModelStep[] | undefined) ?? [],
    worker_max_output_tokens: worker?.max_output_tokens ?? WORKER_DEFAULT_MAX_TOKENS,
    checks: t?.checks ?? [],
    check_params: t?.check_params ?? {},
    sensitive: t?.sensitive === true,
    data_class: t?.data_class ?? 'none',
    agent: ticket.agent,
    business_slug: ticket.business.slug,
    ...override,
  };
}

interface SpawnRow {
  id: string;
  business_id: string;
  ticket_id: string;
  run_id: string | null;
  ticket_type: string;
  brief: Brief;
  phase: Phase;
  rerun_count: number;
  worker_attempt_index: number;
  sample_item_keys: string[] | null;
  batch_artifact_id: string | null;
  settings: SpawnSettings;
}

export async function getSpawn(db: Db, id: string): Promise<SpawnRow> {
  const r = await db.query<SpawnRow>('select * from spawn_runs where id = $1', [id]);
  if (!r.rows[0]) throw new PlatformError('not_found', `no spawn run ${id}`);
  return r.rows[0];
}

async function setPhase(deps: FanoutDeps, id: string, phase: Phase) {
  await deps.db.query('update spawn_runs set phase = $2 where id = $1', [id, phase]);
  deps.onPhase?.(id, phase);
}

// ---- one item ------------------------------------------------------------------------------

const json = (v: unknown) => JSON.stringify(v);
const examples = (xs: Brief['good_examples']) =>
  xs
    .map((x) => `- input: ${json(x.input)}\n  output: ${json(x.output)}\n  why: ${x.why}`)
    .join('\n');

function workerPrompt(config: Config, brief: Brief, input: unknown): string {
  return render(config.prompt('worker.md'), {
    task: brief.task,
    rubric: brief.rubric,
    good_examples: examples(brief.good_examples),
    bad_examples: examples(brief.bad_examples),
    avoid: brief.avoid?.length ? `\nAvoid:\n${brief.avoid.map((a) => `- ${a}`).join('\n')}\n` : '',
    input: json(input),
  });
}

interface StepUsage {
  tokensIn: number;
  tokensOut: number;
  costMusd: number;
}

/** A provider error on an item: the item stays pending and the caller requeues. */
export class FanoutProviderError extends PlatformError {
  constructor(detail: string) {
    super('provider_error', detail);
  }
}

async function processItem(
  deps: FanoutDeps,
  s: SpawnRow,
  item: { id: string; item_key: string; input: unknown },
  usage: StepUsage,
): Promise<void> {
  const step = s.settings.worker[s.worker_attempt_index];
  const prompt = workerPrompt(deps.config, s.brief, item.input);
  let parsed: Record<string, unknown> | null = null;
  for (let attempt = 0; attempt < 2 && parsed === null; attempt++) {
    let r;
    try {
      r = await deps.llm({
        business: s.settings.business_slug,
        actor: s.settings.agent,
        purpose: 'worker',
        ticket_type: s.ticket_type,
        run_id: s.run_id,
        model: step.model,
        effort: step.effort,
        data_class: s.settings.data_class,
        messages: [{ role: 'user', content: prompt }],
        response_schema: s.brief.output_schema,
        max_output_tokens: s.settings.worker_max_output_tokens,
        session_id: `spawn:${s.id}`,
      });
    } catch (e) {
      if (errorCode(e) === 'provider_error') throw new FanoutProviderError((e as Error).message);
      throw e;
    }
    usage.tokensIn += r.usage.in + r.usage.cached;
    usage.tokensOut += r.usage.out + r.usage.reasoning;
    usage.costMusd += r.cost_musd;
    parsed = (r.parsed as Record<string, unknown> | null) ?? null;
  }
  if (parsed === null) {
    await deps.db.query(
      `update spawn_items set state = 'failed', output = null, reasons = '["schema"]' where id = $1`,
      [item.id],
    );
    return;
  }
  let reasons: string[] = [];
  if (s.brief.checked_field && s.settings.checks.length) {
    const text = String(parsed[s.brief.checked_field] ?? '');
    const results = await runChecks(s.settings.checks, {
      text,
      extra: {},
      params: s.settings.check_params,
      business: businessForChecks(deps.config, s.settings.business_slug),
    });
    reasons = results.flatMap((x) =>
      x.result.pass ? [] : x.result.reasons.map((m) => `${x.name}: ${m}`),
    );
  }
  await deps.db.query(
    `update spawn_items set state = $2, output = $3::jsonb, reasons = $4::jsonb where id = $1`,
    [item.id, reasons.length ? 'failed' : 'ok', json(parsed), json(reasons)],
  );
}

/** Processes the pending items among `keys` (or all), `concurrency` at a time. */
async function processPending(deps: FanoutDeps, s: SpawnRow, keys?: string[]): Promise<void> {
  const pending = (
    await deps.db.query<{ id: string; item_key: string; input: unknown }>(
      `select id, item_key, input from spawn_items
        where spawn_run_id = $1 and state = 'pending' and ($2::text[] is null or item_key = any($2))
        order by item_key collate "C"`,
      [s.id, keys ?? null],
    )
  ).rows;
  const concurrency = deps.config.platform().fanout.concurrency;
  const usage: StepUsage = { tokensIn: 0, tokensOut: 0, costMusd: 0 };
  let done = 0;
  let failure: unknown = null;
  const queue = [...pending];
  const flush = async () => {
    if (s.run_id) await recordStep(deps.db, deps.clock, s.run_id, { ...usage });
    usage.tokensIn = usage.tokensOut = usage.costMusd = 0;
  };
  const work = async () => {
    for (let it = queue.shift(); it && !failure; it = queue.shift()) {
      try {
        await processItem(deps, s, it, usage);
      } catch (e) {
        failure = e;
        return;
      }
      done++;
      if (done % ITEMS_PER_STEP === 0) await flush();
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, work));
  if (done % ITEMS_PER_STEP !== 0 && s.run_id && usage.costMusd + usage.tokensIn > 0)
    await deps.db.query(
      'update runs set tokens_in = tokens_in + $2, tokens_out = tokens_out + $3, cost_musd = cost_musd + $4 where id = $1',
      [s.run_id, usage.tokensIn, usage.tokensOut, usage.costMusd],
    );
  if (failure) throw failure;
}

// ---- L2 calls --------------------------------------------------------------------------------

async function l2Call(
  deps: FanoutDeps,
  s: SpawnRow,
  promptFile: string,
  vars: Record<string, unknown>,
  schema: Record<string, unknown>,
): Promise<unknown> {
  const roles = deps.config.catalog().roles;
  const prompt = render(deps.config.prompt(promptFile), vars);
  for (let i = 0; i < 2; i++) {
    const r = await deps.llm({
      business: s.settings.business_slug,
      actor: s.settings.agent,
      purpose: 'l2',
      ticket_type: s.ticket_type,
      run_id: s.run_id,
      model: roles.l2_model,
      effort: roles.l2_effort,
      data_class: s.settings.data_class,
      messages: [{ role: 'user', content: prompt }],
      response_schema: schema,
      max_output_tokens: L2_MAX_OUTPUT_TOKENS,
      session_id: `spawn:${s.id}:l2`,
    });
    if (r.parsed !== null) return r.parsed;
  }
  return null;
}

const PILOT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'reasons'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    reasons: { type: 'array', items: { type: 'string' } },
  },
};
const SAMPLE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['per_item'],
  properties: {
    per_item: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['item_key', 'ok', 'reason'],
        properties: {
          item_key: { type: 'string' },
          ok: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
    },
  },
};

// ---- the four functions ----------------------------------------------------------------------

/**
 * spawnPilot: validates the brief and items, inserts the spawn run and its items,
 * processes the pilot and asks L2 to pass it, moving down the worker list on a fail.
 */
export async function spawnPilot(
  deps: FanoutDeps,
  ticket: SpawnTicket,
  runId: string | null,
  brief: unknown,
  items: Item[],
  settings?: SpawnSettings,
): Promise<string> {
  const id = await createSpawn(deps, ticket, runId, brief, items, settings);
  await runPilot(deps, id);
  return id;
}

/** Validates the brief and items and inserts the spawn run (phase pilot) and its items. */
export async function createSpawn(
  deps: FanoutDeps,
  ticket: SpawnTicket,
  runId: string | null,
  brief: unknown,
  items: Item[],
  settings?: SpawnSettings,
): Promise<string> {
  const b = briefSchema.safeParse(brief);
  if (!b.success)
    throw new PlatformError(
      'bad_brief',
      `the brief is invalid: ${b.error.issues.map((i) => `${i.path.join('.') || '(brief)'}: ${i.message}`).join('; ')}`,
    );
  const f = deps.config.platform().fanout;
  if (!items.length) throw new PlatformError('bad_items', 'no items');
  if (items.length > f.max_items)
    throw new PlatformError('bad_items', `at most ${f.max_items} items (got ${items.length})`);
  const keys = new Set(items.map((i) => i.item_key));
  if (keys.size !== items.length || [...keys].some((k) => typeof k !== 'string' || !k))
    throw new PlatformError('bad_items', 'item keys must be unique, non-empty strings');
  const st = settings ?? settingsFromType(deps.config, ticket);
  if (!st.worker.length)
    throw new PlatformError('no_worker', `${ticket.ticket_type} has no worker list`);

  const r = await deps.db.query<{ id: string }>(
    `insert into spawn_runs (business_id, ticket_id, run_id, ticket_type, brief, phase, settings)
     values ($1, $2, $3, $4, $5::jsonb, 'pilot', $6::jsonb) returning id`,
    [ticket.business.id, ticket.id, runId, ticket.ticket_type, json(b.data), json(st)],
  );
  const id = r.rows[0].id;
  deps.onPhase?.(id, 'pilot');
  for (let start = 0; start < items.length; start += 500) {
    const chunk = items.slice(start, start + 500);
    const v: unknown[] = [id];
    const ph = chunk.map((it, i) => {
      v.push(it.item_key, json(it.input ?? null));
      return `($1, $${i * 2 + 2}, $${i * 2 + 3}::jsonb, 'pending')`;
    });
    await deps.db.query(
      `insert into spawn_items (spawn_run_id, item_key, input, state) values ${ph.join(', ')}`,
      v,
    );
  }
  return id;
}

/** The pilot loop: process the first pilot_size items, L2 pass or move down the worker list. */
export async function runPilot(deps: FanoutDeps, id: string): Promise<Phase> {
  const f = deps.config.platform().fanout;
  for (;;) {
    const s = await getSpawn(deps.db, id);
    if (s.phase !== 'pilot') return s.phase;
    const pilotKeys = (
      await deps.db.query<{ item_key: string }>(
        `select item_key from spawn_items where spawn_run_id = $1 order by item_key collate "C" limit $2`,
        [id, f.pilot_size],
      )
    ).rows.map((x) => x.item_key);
    await processPending(deps, s, pilotKeys);
    const pilot = (
      await deps.db.query(
        `select item_key, input, output, state, reasons from spawn_items
          where spawn_run_id = $1 and item_key = any($2) order by item_key collate "C"`,
        [id, pilotKeys],
      )
    ).rows;
    const v = (await l2Call(
      deps,
      s,
      'l2_pilot.md',
      {
        task: s.brief.task,
        rubric: s.brief.rubric,
        good_examples: examples(s.brief.good_examples),
        bad_examples: examples(s.brief.bad_examples),
        pilot: pilot
          .map(
            (p) =>
              `item ${p.item_key}\ninput: ${json(p.input)}\noutput: ${p.state === 'ok' ? json(p.output) : `(failed: ${(p.reasons as string[]).join('; ')})`}`,
          )
          .join('\n\n'),
      },
      PILOT_SCHEMA,
    )) as { verdict: string; reasons: string[] } | null;
    if (v?.verdict === 'pass') {
      await setPhase(deps, id, 'pilot_reviewed');
      return 'pilot_reviewed';
    }
    const next = s.worker_attempt_index + 1;
    if (next >= s.settings.worker.length) {
      await setPhase(deps, id, 'rejected');
      return 'rejected';
    }
    await deps.db.query('update spawn_runs set worker_attempt_index = $2 where id = $1', [
      id,
      next,
    ]);
    await deps.db.query(
      `update spawn_items set state = 'pending', output = null, reasons = '[]'
        where spawn_run_id = $1 and item_key = any($2)`,
      [id, pilotKeys],
    );
  }
}

/** spawnRun: every pending item; then awaiting_review. */
export async function spawnRun(deps: FanoutDeps, id: string): Promise<Phase> {
  const s = await getSpawn(deps.db, id);
  if (s.phase !== 'pilot_reviewed' && s.phase !== 'running')
    throw new PlatformError('bad_phase', `spawn run ${id} is ${s.phase}, not pilot_reviewed`);
  await setPhase(deps, id, 'running');
  await processPending(deps, { ...s, phase: 'running' });
  await setPhase(deps, id, 'awaiting_review');
  return 'awaiting_review';
}

/** A generator seeded with a string (mulberry32 over its SHA-256). */
function seeded(seed: string): () => number {
  let a = createHash('sha256').update(seed).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The sample of ok item keys for one review pass, seeded by the spawn run ID and rerun_count. */
export function pickSample(okKeys: string[], size: number, seed: string): string[] {
  const keys = [...okKeys].sort();
  if (keys.length <= size) return keys;
  const rand = seeded(seed);
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [keys[i], keys[j]] = [keys[j], keys[i]];
  }
  return keys.slice(0, size);
}

async function saveBatch(deps: FanoutDeps, s: SpawnRow): Promise<ArtifactRow> {
  const ok = (
    await deps.db.query(
      `select item_key, output from spawn_items where spawn_run_id = $1 and state = 'ok'
        order by item_key collate "C"`,
      [s.id],
    )
  ).rows;
  const step = s.settings.worker[Math.min(s.worker_attempt_index, s.settings.worker.length - 1)];
  const a = await saveArtifact(deps.db, deps.dataDir, {
    business: { id: s.business_id, slug: s.settings.business_slug },
    ticket_id: s.ticket_id,
    run_id: s.run_id,
    kind: 'batch',
    content:
      ok.map((x) => json({ item_key: x.item_key, output: x.output })).join('\n') +
      (ok.length ? '\n' : ''),
    summary: `Batch of ${ok.length} items (${s.ticket_type})`,
    author_model: step.model,
    author_vendor: deps.config.catalog().models[step.model]?.vendor ?? null,
    delegated: true,
  });
  await deps.db.query('update spawn_runs set batch_artifact_id = $2 where id = $1', [s.id, a.id]);
  return a;
}

/**
 * L0 rows for the batch: each of the ticket type's checks, run again over the checked field of
 * every ok item, so the publisher's L0 requirement is met by the batch itself.
 */
async function recordBatchL0(deps: FanoutDeps, s: SpawnRow, batch: ArtifactRow): Promise<void> {
  if (!s.brief.checked_field || !s.settings.checks.length) return;
  const ok = (
    await deps.db.query<{ item_key: string; output: Record<string, unknown> }>(
      `select item_key, output from spawn_items where spawn_run_id = $1 and state = 'ok'`,
      [s.id],
    )
  ).rows;
  const business = businessForChecks(deps.config, s.settings.business_slug);
  const failures = new Map<string, string[]>(s.settings.checks.map((c) => [c, []]));
  for (const item of ok) {
    const results = await runChecks(s.settings.checks, {
      text: String(item.output[s.brief.checked_field] ?? ''),
      extra: {},
      params: s.settings.check_params,
      business,
    });
    for (const r of results)
      if (!r.result.pass)
        failures.get(r.name)!.push(...r.result.reasons.map((x) => `${item.item_key}: ${x}`));
  }
  for (const [check, reasons] of failures)
    await insertReview(deps.db, {
      artifact: batch,
      level: 'L0',
      reviewer: `l0:${check}`,
      verdict: reasons.length ? 'fail' : 'pass',
      reasons,
    });
}

/**
 * spawnAccept: reviews a seeded sample with L2 in chunks of 20. Accepts when nothing in
 * the sample is flagged and the failed share is small enough; otherwise spawnRerun.
 */
export async function spawnAccept(deps: FanoutDeps, id: string): Promise<Phase> {
  const f = deps.config.platform().fanout;
  const s = await getSpawn(deps.db, id);
  if (s.phase !== 'awaiting_review')
    throw new PlatformError('bad_phase', `spawn run ${id} is ${s.phase}, not awaiting_review`);
  const all = (
    await deps.db.query<{ item_key: string; input: unknown; output: unknown; state: string }>(
      `select item_key, input, output, state from spawn_items where spawn_run_id = $1`,
      [id],
    )
  ).rows;
  const ok = all.filter((x) => x.state === 'ok');
  const size = s.settings.sensitive ? f.sample_size_sensitive : f.sample_size;
  const sample = pickSample(
    ok.map((x) => x.item_key),
    size,
    `${s.id}:${s.rerun_count}`,
  );
  await deps.db.query('update spawn_runs set sample_item_keys = $2::jsonb where id = $1', [
    id,
    json(sample),
  ]);
  const byKey = new Map(all.map((x) => [x.item_key, x]));
  const flagged = new Map<string, string>();
  for (let i = 0; i < sample.length; i += L2_SAMPLE_CHUNK) {
    const chunk = sample.slice(i, i + L2_SAMPLE_CHUNK);
    const r = (await l2Call(
      deps,
      s,
      'l2_sample.md',
      {
        task: s.brief.task,
        rubric: s.brief.rubric,
        bad_examples: examples(s.brief.bad_examples),
        items: chunk
          .map(
            (k) =>
              `item ${k}\ninput: ${json(byKey.get(k)!.input)}\noutput: ${json(byKey.get(k)!.output)}`,
          )
          .join('\n\n'),
      },
      SAMPLE_SCHEMA,
    )) as { per_item: { item_key: string; ok: boolean; reason: string }[] } | null;
    const answers = new Map((r?.per_item ?? []).map((x) => [x.item_key, x]));
    for (const k of chunk) {
      const a = answers.get(k);
      if (!a) flagged.set(k, r ? 'not reviewed by L2' : 'l2_output_invalid');
      else if (!a.ok) flagged.set(k, a.reason || 'flagged by L2');
    }
  }
  for (const [k, reason] of flagged)
    await deps.db.query(
      `update spawn_items set state = 'flagged', reasons = $3::jsonb where spawn_run_id = $1 and item_key = $2`,
      [id, k, json([reason])],
    );
  const failedShare = all.filter((x) => x.state === 'failed').length / all.length;
  if (!flagged.size && failedShare <= f.max_failed_share) {
    const batch = await saveBatch(deps, s);
    await recordBatchL0(deps, s, batch);
    await recordL2(deps.db, batch, s.settings.agent, 'pass', []);
    await setPhase(deps, id, 'accepted');
    return 'accepted';
  }
  return spawnRerun(deps, id);
}

/**
 * spawnRerun: reruns with the flagged reasons under Avoid, up to max_reruns per worker
 * step, then the next worker step. When the list is exhausted: rejected, and a failing L2.
 */
export async function spawnRerun(deps: FanoutDeps, id: string): Promise<Phase> {
  const f = deps.config.platform().fanout;
  const s = await getSpawn(deps.db, id);
  const reasons = (
    await deps.db.query<{ reasons: string[] }>(
      `select reasons from spawn_items where spawn_run_id = $1 and state = 'flagged' order by item_key collate "C"`,
      [id],
    )
  ).rows.flatMap((x) => x.reasons);
  const failedReasons = (
    await deps.db.query<{ n: number }>(
      `select count(*)::int as n from spawn_items where spawn_run_id = $1 and state = 'failed'`,
      [id],
    )
  ).rows[0].n;
  let rerun = s.rerun_count + 1;
  let attempt = s.worker_attempt_index;
  if (s.rerun_count >= f.max_reruns) {
    rerun = 0;
    attempt += 1;
  }
  if (attempt >= s.settings.worker.length) {
    const batch = await saveBatch(deps, s);
    await recordL2(deps.db, batch, s.settings.agent, 'fail', [
      ...new Set([...reasons, ...(failedReasons ? [`${failedReasons} items failed`] : [])]),
    ]);
    await setPhase(deps, id, 'rejected');
    return 'rejected';
  }
  const brief: Brief = {
    ...s.brief,
    avoid: [...new Set([...(s.brief.avoid ?? []), ...reasons])],
  };
  await deps.db.query(
    `update spawn_runs set rerun_count = $2, worker_attempt_index = $3, brief = $4::jsonb,
       phase = 'pilot_reviewed', sample_item_keys = null where id = $1`,
    [id, rerun, attempt, json(brief)],
  );
  deps.onPhase?.(id, 'pilot_reviewed');
  await deps.db.query(
    `update spawn_items set state = 'pending', output = null, reasons = '[]' where spawn_run_id = $1`,
    [id],
  );
  await spawnRun(deps, id);
  return spawnAccept(deps, id);
}

/** Continues a spawn run from its phase (a requeued run resumes here). */
export async function spawnContinue(deps: FanoutDeps, id: string): Promise<Phase> {
  const s = await getSpawn(deps.db, id);
  if (s.phase === 'pilot') {
    const p = await runPilot(deps, id);
    if (p !== 'pilot_reviewed') return p;
  }
  const cur = (await getSpawn(deps.db, id)).phase;
  if (cur === 'pilot_reviewed' || cur === 'running') await spawnRun(deps, id);
  if ((await getSpawn(deps.db, id)).phase === 'awaiting_review') return spawnAccept(deps, id);
  return (await getSpawn(deps.db, id)).phase;
}

/** Item counts per state. */
export async function spawnCounts(db: Db, id: string): Promise<Record<string, number>> {
  const r = await db.query<{ state: string; n: number }>(
    `select state, count(*)::int as n from spawn_items where spawn_run_id = $1 group by state`,
    [id],
  );
  return Object.fromEntries(r.rows.map((x) => [x.state, x.n]));
}
