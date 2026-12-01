import { join } from 'node:path';
import type { Config } from '../config/loader.js';
import { getBusiness } from '../db/entities.js';
import type { Queryable } from '../db/pool.js';
import { pickSample } from '../fanout/index.js';
import { isoWeekOf } from '../ledger/pnl.js';
import { llmClient, type LlmClient } from '../llmproxy/client.js';
import { insertNotification } from '../notifier/notify.js';
import { openIncident } from '../publisher/publish.js';
import { readArtifact, saveArtifact, type ArtifactRow } from '../review/artifacts.js';
import { registerJob, type SchedulerDeps } from '../scheduler/jobs.js';
import { plantedRun } from './planted.js';
import { capReached, deferIfCapped, registerDeferrable } from './cap.js';
import { addEvalTask } from './evals.js';
import { plantedMisses, scorecard, scorecardText } from './scorecard.js';

export const MISTAKE_CODES = [
  'ignored_dod',
  'unverified_claim',
  'scope_creep',
  'weak_test',
  'rubber_stamp_review',
  'invented_fact',
  'other',
] as const;

export const AUDIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['score', 'mistakes', 'reviewer_missed'],
  properties: {
    score: { type: 'integer', minimum: 1, maximum: 5 },
    mistakes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'note'],
        properties: {
          code: { type: 'string', enum: [...MISTAKE_CODES] },
          note: { type: 'string', maxLength: 200 },
        },
      },
    },
    reviewer_missed: { type: 'boolean' },
  },
};

interface AuditAnswer {
  score: number;
  mistakes: { code: string; note: string }[];
  reviewer_missed: boolean;
}

const ARTIFACT_CHARS = 12_000;

/** The auditor model, or the first L3 model of another vendor when the author shares its vendor. */
export function auditorFor(config: Config, authorVendors: (string | null)[]): string {
  const catalog = config.catalog();
  const auditor = config.audit().auditor.model;
  const vendor = catalog.models[auditor]?.vendor;
  if (!authorVendors.includes(vendor)) return auditor;
  return (
    catalog.roles.l3_order.find((m) => !authorVendors.includes(catalog.models[m]?.vendor)) ??
    auditor
  );
}

interface RunRow {
  id: string;
  ticket_id: string;
  status: string;
  attempt_index: number;
  checkpoint: Record<string, unknown>;
  ticket_type: string;
  definition_of_done: string;
  repo: string | null;
}

/** The eval task input of an audited run: its first call's vars, or a seat task. */
function evalInputOf(run: RunRow, title: string) {
  const calls = (run.checkpoint.calls ?? {}) as Record<string, { vars?: Record<string, unknown> }>;
  const first = Object.entries(calls)[0];
  if (first) return { call: first[0].split('#')[0], vars: first[1].vars ?? {} };
  return {
    call: 'seat',
    vars: {
      repo: run.repo,
      base_sha: (run.checkpoint.base_sha as string | undefined) ?? null,
      title,
      dod: run.definition_of_done,
    },
  };
}

async function auditOne(
  deps: SchedulerDeps & { llm: LlmClient },
  business: { id: string; slug: string },
  run: RunRow,
): Promise<AuditAnswer | null> {
  const arts = (
    await deps.db.query<ArtifactRow>(
      'select * from artifacts where run_id = $1 order by created_at',
      [run.id],
    )
  ).rows;
  const reviews = (
    await deps.db.query(
      `select a.summary, r.level, r.reviewer, r.verdict, r.reasons from reviews r
         join artifacts a on a.id = r.artifact_id where a.run_id = $1 order by r.created_at`,
      [run.id],
    )
  ).rows;
  const ticket = await deps.cp.getTicket(run.ticket_id).catch(() => null);
  const title = ticket?.title ?? run.ticket_id;
  const model = auditorFor(
    deps.config,
    arts.map((a) => a.author_vendor),
  );
  const prompt = deps.config.prompt('audit_run.md');
  const { render } = await import('../harness/template.js');
  const r = await deps.llm({
    business: business.slug,
    actor: 'auditor',
    purpose: 'audit',
    ticket_type: run.ticket_type,
    run_id: null,
    model,
    effort: deps.config.audit().auditor.effort,
    data_class: deps.config.ticketType(business.slug, run.ticket_type)?.config.data_class ?? 'none',
    messages: [
      {
        role: 'user',
        content: render(prompt, {
          title,
          dod: run.definition_of_done,
          artifacts:
            arts
              .map(
                (a) =>
                  `[${a.kind}] ${a.summary}\n${readArtifact(deps.dataDir, a).content.slice(0, ARTIFACT_CHARS)}`,
              )
              .join('\n\n') || '(none)',
          reviews:
            reviews
              .map((x) => `${x.level} ${x.verdict}: ${(x.reasons as string[]).join('; ')}`)
              .join('\n') || '(none)',
        }),
      },
    ],
    response_schema: AUDIT_SCHEMA,
    max_output_tokens: 2000,
    session_id: `audit:${run.id}`,
  });
  const a = r.parsed as AuditAnswer | null;
  if (a?.reviewer_missed && a.score <= 2)
    await addEvalTask(deps.db, {
      business_id: business.id,
      ticket_type: run.ticket_type,
      input: evalInputOf(run, title),
      expected: null,
      source: 'audited',
    });
  return a;
}

async function share(db: Queryable, sql: string, params: unknown[]): Promise<number | null> {
  const r = (await db.query(sql, params)).rows[0];
  return Number(r.d) > 0 ? Number(r.n) / Number(r.d) : null;
}

/** The weekly audit of one business. */
export async function auditWeekly(
  deps: SchedulerDeps & { llm?: LlmClient },
  slug: string,
): Promise<Record<string, unknown>> {
  const deferred = await deferIfCapped(deps, slug, 'audit:weekly', {});
  if (deferred) return deferred;
  const llm = deps.llm ?? llmClient();
  const b = await getBusiness(deps.db, slug);
  const now = deps.clock();
  const since = new Date(now.getTime() - 7 * 86_400_000);
  const week = isoWeekOf(now);
  const cfg = deps.config.audit();
  const agents = (
    await deps.db.query<{ id: string; slug: string }>(
      'select id, slug from agents where business_id = $1 order by slug',
      [b.id],
    )
  ).rows;
  const perAgent: Record<string, unknown> = {};
  const allCodes = new Set<string>();
  for (const agent of agents) {
    const runs = (
      await deps.db.query<RunRow>(
        `select r.id, r.ticket_id, r.status, r.attempt_index, r.checkpoint, m.ticket_type,
                m.definition_of_done, m.repo
           from runs r join ticket_meta m on m.ticket_id = r.ticket_id
          where r.agent_id = $1 and r.ended_at >= $2 and r.ended_at < $3
          order by r.id`,
        [agent.id, since, now],
      )
    ).rows;
    if (!runs.length) continue;
    const sampleIds = new Set(
      pickSample(
        runs.map((r) => r.id),
        cfg.sample_runs_per_agent,
        `${week}:${agent.slug}`,
      ),
    );
    const answers: AuditAnswer[] = [];
    for (const run of runs.filter((r) => sampleIds.has(r.id))) {
      if (await capReached(deps, slug)) break;
      const a = await auditOne({ ...deps, llm }, b, run);
      if (a) answers.push(a);
    }
    const codeRuns = new Map<string, number>();
    for (const a of answers)
      for (const c of new Set(a.mistakes.map((m) => m.code)))
        codeRuns.set(c, (codeRuns.get(c) ?? 0) + 1);
    const codes = [...codeRuns].filter(([, n]) => n >= 3).map(([c]) => c);
    codes.forEach((c) => allCodes.add(c));
    const ids = runs.map((r) => r.id);
    const tickets = [...new Set(runs.map((r) => r.ticket_id))];
    const reasoning = (
      await deps.db.query(
        `select ticket_type, sum(tokens_reasoning)::float8 / nullif(sum(tokens_out + tokens_reasoning), 0) as share
           from llm_calls where run_id = any($1::uuid[]) group by ticket_type order by ticket_type`,
        [ids],
      )
    ).rows;
    perAgent[agent.slug] = {
      runs: runs.length,
      audited: answers.length,
      mean_score: answers.length ? answers.reduce((s, a) => s + a.score, 0) / answers.length : null,
      mistake_codes: codes,
      first_attempt_share: runs.filter((r) => r.attempt_index === 0).length / runs.length,
      escalation_rate:
        (
          await deps.db.query(
            `select count(*)::int as n from notifications
              where business_id = $1 and kind = 'escalation' and created_at >= $2 and created_at < $3
                and left(body, 8) = any($4)`,
            [b.id, since, now, tickets.map((t) => t.slice(0, 8))],
          )
        ).rows[0].n / runs.length,
      l1_fail_rate: await share(
        deps.db,
        `select count(*) filter (where r.verdict = 'fail') as n, count(*) as d from reviews r
           join artifacts a on a.id = r.artifact_id where a.run_id = any($1::uuid[]) and r.level = 'L1'`,
        [ids],
      ),
      l3_fail_rate: await share(
        deps.db,
        `select count(*) filter (where r.verdict = 'fail') as n, count(*) as d from reviews r
           join artifacts a on a.id = r.artifact_id where a.run_id = any($1::uuid[]) and r.level = 'L3'`,
        [ids],
      ),
      reasoning_share: Object.fromEntries(reasoning.map((x) => [x.ticket_type, x.share])),
      audit_flags: (
        await deps.db.query(
          'select count(*)::int as n from audit_flags where run_id = any($1::uuid[])',
          [ids],
        )
      ).rows[0].n,
    };
  }
  const mechanisms = {
    fanout_accepted_without_rerun: await share(
      deps.db,
      `select count(*) filter (where phase = 'accepted' and rerun_count = 0) as n,
              count(*) filter (where phase in ('accepted', 'rejected')) as d
         from spawn_runs where business_id = $1 and created_at >= $2`,
      [b.id, since],
    ),
    warehouse_calls: (
      await deps.db.query(
        'select count(*)::int as n from utility_calls where business_id = $1 and created_at >= $2',
        [b.id, since],
      )
    ).rows[0].n,
    find_then_call_share: await share(
      deps.db,
      `select count(*) filter (where exists (select 1 from utility_calls c
                where c.ticket_id = r.ticket_id and c.created_at >= r.started_at)) as n, count(*) as d
         from runs r join agents a on a.id = r.agent_id
        where a.business_id = $1 and r.started_at >= $2
          and coalesce((r.checkpoint->'mcp'->>'find_utility')::int, 0) > 0`,
      [b.id, since],
    ),
    planted_misses: {
      L1: await plantedMisses(deps.db, 'L1'),
      L3: await plantedMisses(deps.db, 'L3'),
    },
    optimizer: (
      await deps.db.query(
        `select count(*) filter (where status = 'promoted')::int as promoted,
                count(*) filter (where status = 'rolled_back')::int as rolled_back
           from prompt_trials where ended_at >= $1`,
        [since],
      )
    ).rows[0],
  };
  const card = await scorecard(deps, slug, isoWeekOf(new Date(now.getTime() - 7 * 86_400_000)));
  const report = { business: slug, week, agents: perAgent, mechanisms, scorecard: card };
  const art = await saveArtifact(deps.db, deps.dataDir, {
    business: b,
    kind: 'report',
    content: JSON.stringify(report, null, 2),
    summary: `Weekly audit ${week}`,
  });
  await insertNotification(deps.db, {
    businessId: b.id,
    kind: 'audit_weekly',
    body: [
      scorecardText(card),
      '',
      `Mistake codes in 3 or more runs: ${[...allCodes].join(', ') || 'none'}`,
      `Full report: artifact ${art.id.slice(0, 8)}`,
    ].join('\n'),
    dedupeKey: `audit_weekly:${b.id}:${week}`,
  });
  return { report_artifact_id: art.id, agents: Object.keys(perAgent).length };
}

/** The weekly planted test: L1 and L3; a failure opens a merge incident. */
export async function auditPlanted(
  deps: SchedulerDeps & { llm?: LlmClient },
  slug: string,
): Promise<Record<string, unknown>> {
  const deferred = await deferIfCapped(deps, slug, 'audit:planted', {});
  if (deferred) return deferred;
  const b = await getBusiness(deps.db, slug);
  const l1 = await plantedRun(
    { ...deps, dataDir: deps.dataDir ?? join('/tmp') },
    { business: slug, level: 'L1', ticketType: 'pull_request' },
  );
  const l3 = await plantedRun(
    { ...deps, dataDir: deps.dataDir ?? join('/tmp') },
    { business: slug, level: 'L3', ticketType: 'pull_request' },
  );
  if (!l1.passed || !l3.passed)
    await openIncident(deps.db, {
      businessId: b.id,
      actionType: 'merge',
      description: `Weekly planted test: L1 ${l1.misses} misses and ${l1.false_blocks} false blocks; L3 ${l3.misses} misses and ${l3.false_blocks} false blocks.`,
      openedBy: 'auditor',
    });
  return { l1, l3 };
}

registerDeferrable('audit:weekly', (deps, args) => auditWeekly(deps, String(args.business)));
registerDeferrable('audit:planted', (deps, args) => auditPlanted(deps, String(args.business)));

// audit:weekly: Sundays 04:00 UTC, for each business.
registerJob('audit:weekly', {
  schedule: '0 4 * * 0',
  async run(deps) {
    const out: Record<string, unknown> = {};
    for (const slug of deps.config.businesses()) out[slug] = await auditWeekly(deps, slug);
    return out;
  },
});

// audit:planted: Sundays 05:00 UTC.
registerJob('audit:planted', {
  schedule: '0 5 * * 0',
  async run(deps) {
    const out: Record<string, unknown> = {};
    for (const slug of deps.config.businesses()) out[slug] = await auditPlanted(deps, slug);
    return out;
  },
});
