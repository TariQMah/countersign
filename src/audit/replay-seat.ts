import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Deps } from '../cli/deps.js';
import { getBusiness, resolveId } from '../db/entities.js';
import { PlatformError } from '../errors.js';
import { businessForChecks } from '../harness/escalation.js';
import { ensureClone, gitRunner } from '../harness/git.js';
import { restrictedEnv, runShell } from '../harness/proc.js';
import { DEFAULT_DATA_DIR } from '../harness/run.js';
import { llmClient, type LlmClient } from '../llmproxy/client.js';
import type { ArtifactRow } from '../review/artifacts.js';
import { runChecks } from '../review/checks/index.js';
import { runL1 } from '../review/reviewer.js';
import { runSeat } from '../seats/runner.js';
import { recommend, type ReplayLine } from './replay.js';
import { newestEvals } from './evals.js';

/**
 * countersign replay for pull_request: each eval task ({repo, base_sha, title, dod}) runs
 * the seat in a scratch worktree at base_sha, with no push and no pull request, and passes when
 * the L0 checks and L1 pass. Needs an approved proposal for the cost.
 */
export async function replaySeats(
  deps: Deps & { llm?: LlmClient; dataDir?: string; workerToken?: string },
  o: { business: string; seats: string; efforts: string; n?: number; proposal?: string },
): Promise<{ replay_id: string; lines: ReplayLine[] }> {
  if (!o.proposal) throw new PlatformError('proposal_required', '--proposal <id> is required');
  const pid = await resolveId(deps.db, 'proposals', 'id', o.proposal);
  const p = (await deps.db.query('select status from proposals where id = $1', [pid])).rows[0];
  if (p.status !== 'approved')
    throw new PlatformError('proposal_not_approved', `proposal ${o.proposal} is ${p.status}`);
  const cfg = deps.config.audit().replay;
  const owner = deps.config.ticketType(o.business, 'pull_request')!;
  const seatsCfg = deps.config.seats();
  const names = o.seats
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  let efforts = o.efforts
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (efforts.length === 1) efforts = names.map(() => efforts[0]);
  if (!names.length || efforts.length !== names.length)
    throw new PlatformError('bad_args', '--efforts must have one value, or one per seat');
  for (const s of names) if (!seatsCfg[s]) throw new PlatformError('bad_args', `unknown seat ${s}`);
  const first = owner.config.escalation?.find((s) => seatsCfg[s.seat]);
  if (!first) throw new PlatformError('no_seat', 'pull_request has no seat in seats.yaml');
  const steps = [
    { seat: first.seat, effort: first.effort, incumbent: true },
    ...names.map((s, i) => ({ seat: s, effort: efforts[i], incumbent: false })),
  ];
  const b = await getBusiness(deps.db, o.business);
  const tasks = await newestEvals(deps.db, b.id, 'pull_request', 'seat', o.n ?? cfg.coding_n);
  if (!tasks.length) throw new PlatformError('no_tasks', 'no pull_request eval tasks');
  const dataDir = deps.dataDir ?? DEFAULT_DATA_DIR;
  const git = gitRunner(deps.workerToken);
  const llm = deps.llm ?? llmClient();
  const replayId = randomUUID();
  const lines: ReplayLine[] = [];
  for (const s of steps) {
    let passed = 0;
    for (const t of tasks) {
      const v = t.input.vars as { repo: string; base_sha: string; title: string; dod: string };
      const repo = deps.config.repos(o.business)[v.repo];
      let ok = false;
      if (repo && v.base_sha) {
        const repoDir = join(dataDir, 'repos', o.business, v.repo);
        await ensureClone(git, repo.git_url, repoDir);
        mkdirSync(join(dataDir, 'replays'), { recursive: true });
        const wt = join(dataDir, 'replays', `${replayId}-${t.id}-${s.seat}`);
        await git(['worktree', 'add', '--detach', wt, v.base_sha], repoDir);
        try {
          await runShell(repo.install_command, { cwd: wt, env: restrictedEnv() });
          const prompt = [
            `## Ticket\n\nTitle: ${v.title}\n\nDefinition of done: ${v.dod}`,
            deps.config.prompt('seat_pull_request.md'),
          ].join('\n\n');
          const r = await runSeat(seatsCfg[s.seat], { worktree: wt, effort: s.effort, prompt });
          await git(['add', '-A'], wt);
          const diff = await git(['diff', '--cached', v.base_sha], wt);
          if (r.exitCode === 0 && diff.trim()) {
            const checks = await runChecks(owner.config.checks, {
              text: diff,
              extra: {},
              params: owner.config.check_params,
              business: businessForChecks(deps.config, o.business),
              worktree: wt,
              repo,
            });
            if (checks.every((c) => c.result.pass)) {
              const vendor = seatsCfg[s.seat].vendor;
              const l1 = await runL1(
                { db: deps.db, config: deps.config, clock: deps.clock, llm, dataDir },
                {
                  business: b,
                  artifact: {
                    id: randomUUID(),
                    sha256: 'replay',
                    author_vendor: vendor,
                    delegated: false,
                  } as unknown as ArtifactRow,
                  ticketType: 'pull_request',
                  agent: 'engineer',
                  dataClass: owner.config.data_class,
                  dod: v.dod,
                  content: diff,
                  actor: 'auditor',
                  purpose: 'replay',
                  record: false,
                  authorVendor: vendor,
                },
              );
              ok = l1.verdict === 'pass';
            }
          }
        } finally {
          await git.try(['worktree', 'remove', '--force', wt], repoDir);
          rmSync(wt, { recursive: true, force: true });
        }
      }
      if (ok) passed++;
      await deps.db.query(
        `insert into replay_results (replay_id, ticket_type, model, eval_task_id, passed, cost_musd)
         values ($1, 'pull_request', $2, $3, $4, 0)`,
        [replayId, `${s.seat}@${s.effort}`, t.id, ok],
      );
    }
    lines.push({
      model: `${s.seat}@${s.effort}`,
      pass_rate: passed / tasks.length,
      mean_cost_musd: 0,
      incumbent: s.incumbent,
      recommended: false,
    });
  }
  // Seat costs are subscriptions, not per call; a seat is recommended on pass rate alone.
  for (const l of lines.slice(1))
    l.recommended = recommend(lines[0], { ...l, mean_cost_musd: 0 }, cfg);
  return { replay_id: replayId, lines };
}
