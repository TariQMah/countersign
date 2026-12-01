import type { Effort } from '../config/schemas.js';
import { errorCode, PlatformError } from '../errors.js';
import { llmClient, type LlmClient } from '../llmproxy/client.js';
import type { Purpose } from '../llmproxy/service.js';
import '../review/checks/all.js';
import { runChecks, type CheckInput } from '../review/checks/index.js';
import { saveArtifact, type ArtifactKind, type ArtifactRow } from '../review/artifacts.js';
import { runL0 } from '../review/l0.js';
import { runL1, runL3, type ReviewOutcome, type ReviewTarget } from '../review/reviewer.js';
import { getRun, recordStep } from './records.js';
import type { RunContext } from './run.js';
import { render } from './template.js';

/** One position on a workflow call's escalation list. */
export interface ModelStep {
  model: string;
  effort: Effort;
}

/** Thrown inside a run to end it in a particular way; executors translate it into a RunOutcome. */
export class RunSignal extends Error {
  constructor(
    readonly kind: 'escalate' | 'cancel' | 'requeue' | 'ceiling',
    readonly reason: string,
  ) {
    super(reason);
    this.name = 'RunSignal';
  }
}

/** Run step 8: before every step, stop at the run ceiling. */
export async function assertRunCeiling(rc: RunContext): Promise<void> {
  const run = await getRun(rc.deps.db, rc.run.id);
  if (run.step_count >= rc.type.max_steps)
    throw new RunSignal(
      'ceiling',
      `run ceiling: ${run.step_count} steps reached max_steps ${rc.type.max_steps}`,
    );
  if (run.tokens_in + run.tokens_out >= rc.type.max_tokens)
    throw new RunSignal(
      'ceiling',
      `run ceiling: ${run.tokens_in + run.tokens_out} tokens reached max_tokens ${rc.type.max_tokens}`,
    );
}

/** The checked function of ctx.call: from parsed output to the text the checks read and their extras. */
export type Checked = (parsed: unknown) => { text: string; extra?: Record<string, unknown> };

export interface CallInput {
  call: string;
  purpose?: Purpose;
  prompt_file: string;
  vars: Record<string, unknown>;
  response_schema?: Record<string, unknown>;
  checked?: Checked;
  /** Rules enforced in code: each returned reason fails the answer, and the next step is called. */
  validate?: (parsed: unknown) => string[];
  /** Text added to the prompt. */
  feedback?: string;
  /** Position in the escalation list to start at (default 0). */
  from_step?: number;
}

export interface CallResult {
  parsed: unknown;
  model: string;
  vendor: string;
  /** The escalation position that produced the result. */
  step: number;
}

interface Checkpoint {
  calls?: Record<string, CallResult & { vars?: Record<string, unknown> }>;
  once?: Record<string, unknown>;
  [k: string]: unknown;
}

async function loadCheckpoint(rc: RunContext): Promise<Checkpoint> {
  return ((await getRun(rc.deps.db, rc.run.id)).checkpoint ?? {}) as Checkpoint;
}

async function saveCheckpoint(rc: RunContext, cp: Checkpoint): Promise<void> {
  await rc.deps.db.query('update runs set checkpoint = $2::jsonb, updated_at = $3 where id = $1', [
    rc.run.id,
    JSON.stringify(cp),
    rc.deps.clock(),
  ]);
}

/** Business context the L0 checks read. */
export function checkBusiness(rc: RunContext): NonNullable<CheckInput['business']> {
  return businessForChecks(rc.deps.config, rc.business.slug);
}

/** The same, from the config and a business slug (code outside a run: fan-out, publisher). */
export function businessForChecks(
  config: RunContext['deps']['config'],
  slug: string,
): NonNullable<CheckInput['business']> {
  const b = config.business(slug);
  const banned = (config.businessFile(slug, 'banned_claims.txt') ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  return { slug: b.slug, name: b.name, allowedDomains: b.allowed_domains, bannedClaims: banned };
}

/** Runs the ticket type's checks on a text; returns the failure reasons (empty when all pass). */
export async function checkReasons(
  rc: RunContext,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<string[]> {
  const results = await runChecks(rc.type.checks, {
    text,
    extra,
    params: rc.type.check_params,
    business: checkBusiness(rc),
  });
  return results.flatMap((r) =>
    r.result.pass ? [] : r.result.reasons.map((x) => `${r.name}: ${x}`),
  );
}

/** Hooks the audit module attaches to ctx.call (shadow runs and prompt trials). */
export interface CallHooks {
  template?: (
    rc: RunContext,
    call: string,
    promptFile: string,
    template: string,
  ) => Promise<string>;
  after?: (rc: RunContext, input: CallInput, result: CallResult, ctx: WorkflowCtx) => Promise<void>;
}
export const callHooks: CallHooks = {};

/** The ctx a workflow function receives (ticket kind workflow). */
export interface WorkflowCtx {
  rc: RunContext;
  context: string;
  params: Record<string, unknown>;
  llm: LlmClient;
  call(input: CallInput): Promise<CallResult>;
  once<T>(key: string, fn: () => Promise<T>): Promise<T>;
  artifact(input: ArtifactInput): Promise<ArtifactRow>;
  /** An L1 or L3 review of an artifact; each reviewer call counts as a run step. */
  review(
    level: 'L1' | 'L3',
    artifact: ArtifactRow,
    opts?: { rubricType?: string },
  ): Promise<ReviewOutcome>;
}

export interface ArtifactInput {
  kind: ArtifactKind;
  content: string;
  summary: string;
  author_model?: string | null;
  author_vendor?: string | null;
  delegated?: boolean;
  /** When given, the ticket type's checks run again on this text and record L0 rows. */
  checked?: { text: string; extra?: Record<string, unknown> };
}

export function makeWorkflowCtx(
  rc: RunContext,
  llm: LlmClient = rc.deps.llm ?? llmClient(),
): WorkflowCtx {
  const seq = new Map<string, number>();
  const ctx: WorkflowCtx = {
    rc,
    context: rc.context,
    params: rc.params ?? {},
    llm,

    async once<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const cp = await loadCheckpoint(rc);
      if (cp.once && key in cp.once) return cp.once[key] as T;
      const value = await fn();
      const fresh = await loadCheckpoint(rc);
      fresh.once = { ...(fresh.once ?? {}), [key]: value === undefined ? null : value };
      await saveCheckpoint(rc, fresh);
      return value;
    },

    async review(level, artifact, opts = {}) {
      await assertRunCeiling(rc);
      const target: ReviewTarget = {
        business: rc.business,
        artifact,
        ticketType: opts.rubricType ?? rc.meta.ticket_type,
        agent: rc.agent.slug,
        dataClass: rc.type.data_class,
        dod: rc.meta.definition_of_done,
        runId: rc.run.id,
        onCall: async (r) =>
          recordStep(rc.deps.db, rc.deps.clock, rc.run.id, {
            tokensIn: r ? r.usage.in + r.usage.cached : 0,
            tokensOut: r ? r.usage.out + r.usage.reasoning : 0,
            costMusd: r?.cost_musd ?? 0,
          }),
      };
      const reviewDeps = {
        db: rc.deps.db,
        config: rc.deps.config,
        clock: rc.deps.clock,
        llm,
        dataDir: rc.deps.dataDir,
      };
      return level === 'L1' ? runL1(reviewDeps, target) : runL3(reviewDeps, target);
    },

    async artifact(input: ArtifactInput): Promise<ArtifactRow> {
      const a = await saveArtifact(rc.deps.db, rc.deps.dataDir, {
        business: rc.business,
        ticket_id: rc.ticket.id,
        run_id: rc.run.id,
        kind: input.kind,
        content: input.content,
        summary: input.summary,
        author_model: input.author_model,
        author_vendor: input.author_vendor,
        delegated: input.delegated,
      });
      if (input.checked)
        await runL0(rc.deps.db, {
          artifact: a,
          type: rc.type,
          checked: input.checked,
          business: checkBusiness(rc),
        });
      return a;
    },

    async call(input: CallInput): Promise<CallResult> {
      const n = (seq.get(input.call) ?? 0) + 1;
      seq.set(input.call, n);
      const key = `${input.call}#${n}`;
      const stored = (await loadCheckpoint(rc)).calls?.[key];
      if (stored)
        return {
          parsed: stored.parsed,
          model: stored.model,
          vendor: stored.vendor,
          step: stored.step,
        };

      const def = rc.type.calls?.[input.call];
      if (!def)
        throw new PlatformError(
          'unknown_call',
          `ticket type ${rc.meta.ticket_type} has no call ${input.call}`,
        );
      const list = def.escalation as ModelStep[];
      const catalog = rc.deps.config.catalog();
      let template = rc.deps.config.prompt(input.prompt_file);
      if (callHooks.template)
        template = await callHooks.template(rc, input.call, input.prompt_file, template);
      const base = render(template, input.vars);
      let reasons: string[] = [];
      for (let i = input.from_step ?? 0; i < list.length; i++) {
        const step = list[i];
        await assertRunCeiling(rc);
        const tail = [
          input.feedback,
          reasons.length ? `Your previous answer was rejected:\n- ${reasons.join('\n- ')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');
        let res;
        try {
          res = await llm({
            business: rc.business.slug,
            actor: rc.agent.slug,
            purpose: input.purpose ?? 'work',
            ticket_type: rc.meta.ticket_type,
            run_id: rc.run.id,
            model: step.model,
            effort: step.effort,
            data_class: rc.type.data_class,
            messages: [{ role: 'user', content: tail ? `${base}\n\n${tail}` : base }],
            response_schema: input.response_schema,
            max_output_tokens: def.max_output_tokens,
            session_id: rc.run.id,
          });
        } catch (e) {
          await recordStep(rc.deps.db, rc.deps.clock, rc.run.id, {});
          if (errorCode(e) === 'provider_error') {
            if (rc.type.deferrable)
              throw new RunSignal('requeue', `provider_error on ${step.model}`);
            // Not deferrable: move to the next step whose model differs.
            let j = i + 1;
            while (j < list.length && list[j].model === step.model) j++;
            reasons = [`the provider for ${step.model} failed`];
            i = j - 1;
            continue;
          }
          throw new RunSignal(
            'escalate',
            `model call ${input.call} failed: ${errorCode(e)}: ${(e as Error).message}`,
          );
        }
        await recordStep(rc.deps.db, rc.deps.clock, rc.run.id, {
          tokensIn: res.usage.in + res.usage.cached,
          tokensOut: res.usage.out + res.usage.reasoning,
          costMusd: res.cost_musd,
        });
        if (input.response_schema && res.parsed === null) {
          reasons = ['the answer did not match the required JSON schema'];
          continue;
        }
        const parsed = input.response_schema ? res.parsed : res.content;
        if (input.checked) {
          const c = input.checked(parsed);
          const failed = await checkReasons(rc, c.text, c.extra ?? {});
          if (failed.length) {
            reasons = failed;
            continue;
          }
        }
        if (input.validate) {
          const failed = input.validate(parsed);
          if (failed.length) {
            reasons = failed;
            continue;
          }
        }
        const result: CallResult = {
          parsed,
          model: step.model,
          vendor: catalog.models[step.model].vendor,
          step: i,
        };
        const cp = await loadCheckpoint(rc);
        cp.calls = { ...(cp.calls ?? {}), [key]: { ...result, vars: input.vars } };
        await saveCheckpoint(rc, cp);
        if (callHooks.after) await callHooks.after(rc, input, result, ctx);
        return result;
      }
      if (rc.type.on_fail === 'cancel')
        throw new RunSignal(
          'cancel',
          `call ${input.call}: escalation list exhausted (${reasons.join('; ')})`,
        );
      throw new RunSignal(
        'escalate',
        `call ${input.call}: escalation list exhausted (${reasons.join('; ')})`,
      );
    },
  };
  return ctx;
}
