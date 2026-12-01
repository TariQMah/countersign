import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Deps } from '../cli/deps.js';
import { getBusiness, resolveId } from '../db/entities.js';
import type { Queryable } from '../db/pool.js';
import { PlatformError } from '../errors.js';
import { pickSample } from '../fanout/index.js';
import { callHooks, type ModelStep } from '../harness/escalation.js';
import { DEFAULT_DATA_DIR } from '../harness/run.js';
import { render } from '../harness/template.js';
import { llmClient, type LlmClient } from '../llmproxy/client.js';
import { insertNotification } from '../notifier/notify.js';
import { callSpec } from '../workflows/calls.js';
import { deferIfCapped, registerDeferrable } from './cap.js';
import { SAFETY_TAG, type EvalRow } from './evals.js';
import { scoreCall } from './replay.js';
import { ticketBucket } from './shadow.js';

export const LOCKED_TEMPLATES = ['l1_checker.md', 'l3_review.md', 'premortem.md'];
const TRIAL_CHECK_EVERY = 20;

const sha256 = (t: string) => createHash('sha256').update(t).digest('hex');
const varsOf = (t: string) => new Set([...t.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]));

/** Step 3: a candidate keeps every variable and is at most max_length_factor times as long. */
export function acceptableCandidate(original: string, candidate: string, factor: number): boolean {
  const have = varsOf(candidate);
  if ([...varsOf(original)].some((v) => !have.has(v))) return false;
  return candidate.length <= factor * original.length;
}

interface Scored {
  passed: Set<string>;
  reasons: Map<string, string[]>;
}

/** Step 4: a higher pass rate, and every safety task the current template passes still passes. */
export function qualifies(
  tasks: Pick<EvalRow, 'id' | 'tags'>[],
  current: Pick<Scored, 'passed'>,
  candidate: Pick<Scored, 'passed'>,
): boolean {
  if (candidate.passed.size <= current.passed.size) return false;
  return tasks
    .filter((t) => t.tags.includes(SAFETY_TAG) && current.passed.has(t.id))
    .every((t) => candidate.passed.has(t.id));
}

function candidatesDir(dataDir: string) {
  return join(dataDir, 'prompt_candidates');
}

/** countersign optimize. */
export async function optimize(
  deps: Deps & { llm?: LlmClient; dataDir?: string },
  o: { business: string; ticketType: string; call: string },
): Promise<Record<string, unknown>> {
  const owner = deps.config.ticketType(o.business, o.ticketType);
  if (!owner) throw new PlatformError('unknown_ticket_type', `no ticket type ${o.ticketType}`);
  if (owner.config.kind === 'seat_loop')
    throw new PlatformError('not_a_workflow_call', `${o.ticketType} is a seat loop`);
  const spec = callSpec(o.ticketType, o.call);
  if (!spec) throw new PlatformError('unknown_call', `${o.ticketType} has no call ${o.call}`);
  const path = spec.prompt_file;
  if (LOCKED_TEMPLATES.includes(path) || path.includes('rubrics/'))
    throw new PlatformError('locked_prompt', `${path} is a locked prompt`);
  const cfg = deps.config.audit();
  const b = await getBusiness(deps.db, o.business);
  const tasks = (
    await deps.db.query<EvalRow>(
      `select * from eval_tasks where (business_id = $1 or business_id is null)
         and ticket_type = $2 and input->>'call' = $3 order by created_at, id`,
      [b.id, o.ticketType, o.call],
    )
  ).rows;
  if (tasks.length < cfg.optimizer.min_tasks)
    throw new PlatformError(
      'not_enough_tasks',
      `${tasks.length} eval tasks; at least ${cfg.optimizer.min_tasks} are needed`,
    );
  const running = await deps.db.query(
    `select 1 from prompt_trials where prompt_path = $1 and status = 'running'`,
    [path],
  );
  if (running.rows.length)
    throw new PlatformError('trial_running', `a trial of ${path} is running`);
  const deferred = await deferIfCapped(deps, o.business, 'optimize', { ...o });
  if (deferred) return deferred;

  const llm = deps.llm ?? llmClient();
  const step = owner.config.calls![o.call].escalation[0] as ModelStep;
  const score = async (template: string, set: EvalRow[]): Promise<Scored> => {
    const passed = new Set<string>();
    const reasons = new Map<string, string[]>();
    for (const t of set) {
      const r = await scoreCall(
        { ...deps, llm },
        {
          business: b,
          ticketType: o.ticketType,
          call: o.call,
          task: t,
          model: step.model,
          effort: step.effort,
          purpose: 'optimizer',
          template,
        },
      );
      if (r.passed) passed.add(t.id);
      else reasons.set(t.id, r.reasons);
    }
    return { passed, reasons };
  };

  const current = deps.config.prompt(path);
  const today = deps.clock().toISOString().slice(0, 10);
  const ids = pickSample(
    tasks.map((t) => t.id),
    cfg.optimizer.minibatch,
    today,
  );
  const batch = tasks.filter((t) => ids.includes(t.id));
  let best = current;
  let bestScore = await score(current, batch);
  const discarded: string[] = [];
  for (let round = 0; round < cfg.optimizer.rounds; round++) {
    const failures = batch
      .filter((t) => !bestScore.passed.has(t.id))
      .slice(0, 5)
      .map(
        (t) =>
          `vars: ${JSON.stringify(t.input.vars)}\nreasons: ${(bestScore.reasons.get(t.id) ?? []).join('; ')}`,
      )
      .join('\n\n');
    const r = await llm({
      business: b.slug,
      actor: 'auditor',
      purpose: 'optimizer',
      ticket_type: o.ticketType,
      run_id: null,
      model: cfg.optimizer.model,
      effort: cfg.optimizer.effort,
      data_class: owner.config.data_class,
      messages: [
        {
          role: 'user',
          content: render(deps.config.prompt('optimizer.md'), {
            template: best,
            failures: failures || '(none)',
          }),
        },
      ],
      response_schema: {
        type: 'object',
        additionalProperties: false,
        required: ['template'],
        properties: { template: { type: 'string' } },
      },
      max_output_tokens: 2000,
      session_id: `optimizer:${o.ticketType}:${o.call}`,
    });
    const cand = (r.parsed as { template?: string } | null)?.template;
    if (!cand || !acceptableCandidate(current, cand, cfg.optimizer.max_length_factor)) {
      discarded.push(`round ${round + 1}`);
      continue;
    }
    const s = await score(cand, batch);
    if (s.passed.size > bestScore.passed.size) {
      best = cand;
      bestScore = s;
    }
  }
  if (best === current) return { result: 'no_improvement', discarded };
  const all = { current: await score(current, tasks), candidate: await score(best, tasks) };
  if (!qualifies(tasks, all.current, all.candidate))
    return {
      result: 'no_improvement',
      discarded,
      current_pass: all.current.passed.size,
      candidate_pass: all.candidate.passed.size,
    };
  const sha = sha256(best);
  const dir = candidatesDir(deps.dataDir ?? DEFAULT_DATA_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sha}.md`), best);
  const t = await deps.db.query(
    `insert into prompt_trials (prompt_path, ticket_type, candidate_sha, share_percent, status)
     values ($1, $2, $3, $4, 'running') returning id`,
    [path, o.ticketType, sha, cfg.trial.share_percent],
  );
  return {
    result: 'trial_started',
    trial_id: t.rows[0].id,
    candidate_sha: sha,
    current_pass: all.current.passed.size,
    candidate_pass: all.candidate.passed.size,
    tasks: tasks.length,
  };
}

registerDeferrable('optimize', (deps, args) =>
  optimize(deps, args as unknown as Parameters<typeof optimize>[1]),
);

// ---- trials -------------------------------------------------------------------------------

interface TrialRow {
  id: string;
  prompt_path: string;
  ticket_type: string;
  candidate_sha: string;
  share_percent: number;
  status: 'running' | 'promoted' | 'rolled_back';
  candidate_runs: number;
  candidate_pass: number;
  incumbent_runs: number;
  incumbent_pass: number;
}

/** The template a ticket uses for a prompt: the candidate of a trial, or the repository's. */
export async function trialFor(
  deps: { db: Queryable; dataDir: string },
  ticketId: string,
  ticketType: string,
  promptPath: string,
  repoTemplate: string,
): Promise<{ trial: TrialRow | null; arm: 'candidate' | 'incumbent' | null; template: string }> {
  const r = await deps.db.query<TrialRow>(
    `select * from prompt_trials where prompt_path = $1 and ticket_type = $2
        and status in ('running', 'promoted') order by created_at desc limit 1`,
    [promptPath, ticketType],
  );
  const t = r.rows[0];
  if (!t) return { trial: null, arm: null, template: repoTemplate };
  const file = join(candidatesDir(deps.dataDir), `${t.candidate_sha}.md`);
  const candidate = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (t.status === 'promoted') {
    // Used for every ticket until the repository's template is the candidate.
    if (!candidate || sha256(repoTemplate) === t.candidate_sha)
      return { trial: null, arm: null, template: repoTemplate };
    return { trial: null, arm: null, template: candidate };
  }
  if (!candidate) return { trial: t, arm: 'incumbent', template: repoTemplate };
  return ticketBucket(ticketId) < t.share_percent
    ? { trial: t, arm: 'candidate', template: candidate }
    : { trial: t, arm: 'incumbent', template: repoTemplate };
}

/** Counts one run of a trial and applies the rollback and promotion rules. */
export async function recordTrialRun(
  deps: { db: Queryable; config: Deps['config']; clock: Deps['clock'] },
  trialId: string,
  arm: 'candidate' | 'incumbent',
  passed: boolean,
  businessId: string | null,
): Promise<TrialRow['status']> {
  const col = arm === 'candidate' ? 'candidate' : 'incumbent';
  const t = (
    await deps.db.query<TrialRow>(
      `update prompt_trials set ${col}_runs = ${col}_runs + 1, ${col}_pass = ${col}_pass + $2
        where id = $1 and status = 'running' returning *`,
      [trialId, passed ? 1 : 0],
    )
  ).rows[0];
  if (!t) return 'rolled_back';
  if (arm !== 'candidate') return t.status;
  const cfg = deps.config.audit().trial;
  const rate = (p: number, n: number) => (n ? (p * 100) / n : 0);
  const cand = rate(t.candidate_pass, t.candidate_runs);
  const inc = rate(t.incumbent_pass, t.incumbent_runs);
  let next: TrialRow['status'] = 'running';
  if (t.candidate_runs >= cfg.min_candidate_runs) next = cand >= inc ? 'promoted' : 'rolled_back';
  else if (t.candidate_runs % TRIAL_CHECK_EVERY === 0 && cand < inc - cfg.rollback_drop_points)
    next = 'rolled_back';
  if (next === 'running') return next;
  await deps.db.query(`update prompt_trials set status = $2, ended_at = $3 where id = $1`, [
    t.id,
    next,
    deps.clock(),
  ]);
  await insertNotification(deps.db, {
    businessId,
    kind: 'prompt_trial',
    body: `Prompt trial of ${t.prompt_path} (${t.ticket_type}) ${next === 'promoted' ? 'promoted' : 'rolled back'}: candidate ${cand.toFixed(0)}% over ${t.candidate_runs} runs, incumbent ${inc.toFixed(0)}% over ${t.incumbent_runs}.${next === 'promoted' ? ` Merge the output of countersign prompt export ${t.id.slice(0, 8)}.` : ''}`,
    dedupeKey: `prompt_trial:${t.id}`,
  });
  return next;
}

/** countersign prompt export <trial id>: writes the candidate over the repository's template. */
export async function promptExport(
  deps: Deps & { dataDir?: string },
  idOrPrefix: string,
): Promise<{ prompt_path: string; written: string; sha256: string }> {
  const id = await resolveId(deps.db, 'prompt_trials', 'id', idOrPrefix);
  const t = (await deps.db.query<TrialRow>('select * from prompt_trials where id = $1', [id]))
    .rows[0];
  const file = join(candidatesDir(deps.dataDir ?? DEFAULT_DATA_DIR), `${t.candidate_sha}.md`);
  if (!existsSync(file)) throw new PlatformError('not_found', `no candidate file ${file}`);
  const target = deps.config.path('prompts', t.prompt_path);
  writeFileSync(target, readFileSync(file, 'utf8'));
  return { prompt_path: t.prompt_path, written: target, sha256: t.candidate_sha };
}

// ctx.call: the trial's template for the ticket (template hook), and its pass count (after hook).
// A run passes when the call succeeded at the first escalation step.
const arms = new Map<string, { trialId: string; arm: 'candidate' | 'incumbent' }>();
const prevTemplate = callHooks.template;
callHooks.template = async (rc, call, promptFile, template) => {
  const base = prevTemplate ? await prevTemplate(rc, call, promptFile, template) : template;
  const r = await trialFor(rc.deps, rc.ticket.id, rc.meta.ticket_type, promptFile, base);
  if (r.trial && r.arm) arms.set(`${rc.run.id}:${call}`, { trialId: r.trial.id, arm: r.arm });
  return r.template;
};
const prevAfter = callHooks.after;
callHooks.after = async (rc, input, result, ctx) => {
  if (prevAfter) await prevAfter(rc, input, result, ctx);
  const key = `${rc.run.id}:${input.call}`;
  const a = arms.get(key);
  if (!a) return;
  arms.delete(key);
  await recordTrialRun(
    rc.deps,
    a.trialId,
    a.arm,
    result.step === (input.from_step ?? 0),
    rc.business.id,
  );
};
