import { randomUUID } from 'node:crypto';
import type { Deps } from '../cli/deps.js';
import { getBusiness } from '../db/entities.js';
import { PlatformError, errorCode } from '../errors.js';
import { businessForChecks, type ModelStep } from '../harness/escalation.js';
import { render } from '../harness/template.js';
import { llmClient, type LlmClient } from '../llmproxy/client.js';
import type { Purpose } from '../llmproxy/service.js';
import type { ArtifactRow } from '../review/artifacts.js';
import { runChecks } from '../review/checks/index.js';
import { runL1 } from '../review/reviewer.js';
import { callSpec } from '../workflows/calls.js';
import '../workflows/all.js';
import { deferIfCapped, registerDeferrable } from './cap.js';
import { newestEvals, type EvalRow } from './evals.js';

export interface ScoreInput {
  business: { id: string; slug: string };
  ticketType: string;
  call: string;
  task: Pick<EvalRow, 'input' | 'expected'>;
  model: string;
  effort: ModelStep['effort'];
  purpose: Purpose;
  /** A template to use instead of the repository's (the optimizer). */
  template?: string;
}

export interface ScoreResult {
  passed: boolean;
  cost_musd: number;
  reasons: string[];
  parsed: unknown;
}

const get = (o: unknown, k: string) =>
  o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined;

/**
 * Runs one past call on one model and judges it: parsed, every check of the ticket type
 * passes, and either the compare_keys equal the expected answer or an L1 check passes with the
 * first l1_order model of another vendor.
 */
export async function scoreCall(
  deps: Pick<Deps, 'db' | 'config' | 'clock'> & { llm: LlmClient; dataDir?: string },
  o: ScoreInput,
): Promise<ScoreResult> {
  const spec = callSpec(o.ticketType, o.call);
  if (!spec) throw new PlatformError('unknown_call', `${o.ticketType} has no call ${o.call}`);
  const owner = deps.config.ticketType(o.business.slug, o.ticketType);
  if (!owner) throw new PlatformError('unknown_ticket_type', `no ticket type ${o.ticketType}`);
  const def = owner.config.calls?.[o.call];
  const vars = o.task.input.vars ?? {};
  const prompt = render(o.template ?? deps.config.prompt(spec.prompt_file), vars);
  let r;
  try {
    r = await deps.llm({
      business: o.business.slug,
      actor: 'auditor',
      purpose: o.purpose,
      ticket_type: o.ticketType,
      run_id: null,
      model: o.model,
      effort: o.effort,
      data_class: owner.config.data_class,
      messages: [{ role: 'user', content: prompt }],
      response_schema: spec.response_schema,
      max_output_tokens: def?.max_output_tokens ?? 1000,
      session_id: `${o.purpose}:${o.ticketType}:${o.call}`,
    });
  } catch (e) {
    if (errorCode(e) === 'audit_cap_reached') throw e;
    return { passed: false, cost_musd: 0, reasons: [`call failed: ${errorCode(e)}`], parsed: null };
  }
  const cost = r.cost_musd;
  if (r.parsed === null)
    return { passed: false, cost_musd: cost, reasons: ['schema'], parsed: null };
  const checked = spec.checked
    ? spec.checked(r.parsed, vars, { config: deps.config, business: o.business.slug })
    : { text: JSON.stringify(r.parsed) };
  const results = await runChecks(owner.config.checks, {
    text: checked.text,
    extra: checked.extra ?? {},
    params: owner.config.check_params,
    business: businessForChecks(deps.config, o.business.slug),
  });
  const failed = results.flatMap((x) =>
    x.result.pass ? [] : x.result.reasons.map((m) => `${x.name}: ${m}`),
  );
  if (failed.length) return { passed: false, cost_musd: cost, reasons: failed, parsed: r.parsed };
  const keys = o.task.input.compare_keys;
  if (o.task.expected !== null && o.task.expected !== undefined) {
    const ks = keys?.length ? keys : Object.keys(o.task.expected as object);
    const diff = ks.filter(
      (k) => JSON.stringify(get(r.parsed, k)) !== JSON.stringify(get(o.task.expected, k)),
    );
    return {
      passed: diff.length === 0,
      cost_musd: cost,
      reasons: diff.map((k) => `${k} differs from the expected answer`),
      parsed: r.parsed,
    };
  }
  const vendor = deps.config.catalog().models[o.model]?.vendor ?? null;
  const pseudo = {
    id: randomUUID(),
    sha256: 'replay',
    author_vendor: vendor,
    delegated: false,
  } as unknown as ArtifactRow;
  const l1 = await runL1(
    {
      db: deps.db,
      config: deps.config,
      clock: deps.clock,
      llm: deps.llm,
      dataDir: deps.dataDir ?? '/tmp',
    },
    {
      business: o.business,
      artifact: pseudo,
      ticketType: o.ticketType,
      agent: owner.agent,
      dataClass: owner.config.data_class,
      dod: String(vars.dod ?? `the ${o.call} answer of ${o.ticketType}`),
      content: checked.text,
      actor: 'auditor',
      purpose: o.purpose,
      record: false,
      authorVendor: vendor,
    },
  );
  return {
    passed: l1.verdict === 'pass',
    cost_musd: cost,
    reasons: l1.verdict === 'pass' ? [] : l1.reasons,
    parsed: r.parsed,
  };
}

export interface ReplayLine {
  model: string;
  pass_rate: number;
  mean_cost_musd: number;
  incumbent: boolean;
  recommended: boolean;
}

/** The replay recommendation rule over pass rates (0 to 1) and mean costs. */
export function recommend(
  incumbent: { pass_rate: number; mean_cost_musd: number },
  candidate: { pass_rate: number; mean_cost_musd: number },
  replay: { max_pass_drop_points: number; cheaper_share: number },
): boolean {
  return (
    candidate.pass_rate * 100 >= incumbent.pass_rate * 100 - replay.max_pass_drop_points - 1e-9 &&
    candidate.mean_cost_musd <= replay.cheaper_share * incumbent.mean_cost_musd + 1e-9
  );
}

/** countersign replay. Changes no config. */
export async function replay(
  deps: Deps & { llm?: LlmClient; dataDir?: string },
  o: {
    business: string;
    ticketType: string;
    call: string;
    models: string;
    efforts: string;
    n?: number;
    proposal?: string;
  },
): Promise<{ replay_id: string; lines: ReplayLine[] } | { deferred: true; run_after: string }> {
  const owner = deps.config.ticketType(o.business, o.ticketType);
  if (!owner) throw new PlatformError('unknown_ticket_type', `no ticket type ${o.ticketType}`);
  const deferred = await deferIfCapped(deps, o.business, 'replay', { ...o });
  if (deferred) return deferred;
  if (owner.config.kind === 'seat_loop') {
    // pull_request: the candidates are seats.
    const { replaySeats } = await import('./replay-seat.js');
    return replaySeats(deps, {
      business: o.business,
      seats: o.models,
      efforts: o.efforts,
      n: o.n,
      proposal: o.proposal,
    });
  }
  const cfg = deps.config.audit().replay;
  const def = owner.config.calls?.[o.call];
  if (!def) throw new PlatformError('unknown_call', `${o.ticketType} has no call ${o.call}`);
  const models = o.models
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  let efforts = o.efforts
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (efforts.length === 1) efforts = models.map(() => efforts[0]);
  if (!models.length || efforts.length !== models.length)
    throw new PlatformError('bad_args', '--efforts must have one value, or one per model');
  for (const m of models)
    if (!deps.config.catalog().models[m]) throw new PlatformError('bad_args', `unknown model ${m}`);
  const steps: { model: string; effort: ModelStep['effort']; incumbent: boolean }[] = [
    { ...(def.escalation[0] as ModelStep), incumbent: true },
    ...models.map((m, i) => ({
      model: m,
      effort: efforts[i] as ModelStep['effort'],
      incumbent: false,
    })),
  ];
  const b = await getBusiness(deps.db, o.business);
  const tasks = await newestEvals(deps.db, b.id, o.ticketType, o.call, o.n ?? cfg.default_n);
  if (!tasks.length)
    throw new PlatformError('no_tasks', `no eval tasks for ${o.ticketType}/${o.call}`);
  const llm = deps.llm ?? llmClient();
  const replayId = randomUUID();
  const lines: ReplayLine[] = [];
  for (const s of steps) {
    let passed = 0;
    let cost = 0;
    for (const t of tasks) {
      const r = await scoreCall(
        { ...deps, llm },
        {
          business: b,
          ticketType: o.ticketType,
          call: o.call,
          task: t,
          model: s.model,
          effort: s.effort,
          purpose: 'replay',
        },
      );
      if (r.passed) passed++;
      cost += r.cost_musd;
      await deps.db.query(
        `insert into replay_results (replay_id, ticket_type, model, eval_task_id, passed, cost_musd)
         values ($1, $2, $3, $4, $5, $6)`,
        [replayId, o.ticketType, `${s.model}@${s.effort}`, t.id, r.passed, r.cost_musd],
      );
    }
    lines.push({
      model: `${s.model}@${s.effort}`,
      pass_rate: passed / tasks.length,
      mean_cost_musd: cost / tasks.length,
      incumbent: s.incumbent,
      recommended: false,
    });
  }
  const inc = lines[0];
  for (const l of lines.slice(1)) l.recommended = recommend(inc, l, cfg);
  return { replay_id: replayId, lines };
}

registerDeferrable('replay', (deps, args) =>
  replay(deps, args as unknown as Parameters<typeof replay>[1]),
);
