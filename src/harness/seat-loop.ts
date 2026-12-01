import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RepoConfig, SeatConfig } from '../config/schemas.js';
import { repoSlug } from '../githost/port.js';
import { runSeat, type SeatResult } from '../seats/runner.js';
import { ensureClone, gitRunner, type Git } from './git.js';
import { restrictedEnv, runShell } from './proc.js';
import { mergeCheckpoint, recordStep } from './records.js';
import type { RunContext } from './run.js';

export const ENGINEER_AUTHOR = 'platform-engineer <engineer@platform.invalid>';

/** A step of the seat escalation list with its seat configuration resolved. */
export interface SeatStep {
  seat: string;
  effort: string;
  config: SeatConfig;
}

/** The escalation list with steps that name an undefined seat removed. */
export function seatSteps(rc: RunContext): SeatStep[] {
  const seats = rc.deps.config.seats();
  return (rc.type.escalation ?? [])
    .filter((s) => seats[s.seat])
    .map((s) => ({ seat: s.seat, effort: s.effort, config: seats[s.seat] }));
}

export interface Workspace {
  git: Git;
  repo: RepoConfig;
  repoName: string;
  repoDir: string;
  worktree: string;
  branch: string;
  baseSha: string;
}

/** Seat loop step 1 and 2: the clone and the ticket's worktree (reused if the branch exists). */
export async function prepareWorkspace(rc: RunContext): Promise<Workspace> {
  const { deps } = rc;
  const repoName = rc.meta.repo!;
  const repo = deps.config.repos(rc.business.slug)[repoName];
  const git = gitRunner(deps.workerToken);
  const repoDir = join(deps.dataDir, 'repos', rc.business.slug, repoName);
  await ensureClone(git, repo.git_url, repoDir);
  const worktree = join(deps.dataDir, 'worktrees', rc.ticket.id);
  const branch = `t/${rc.ticket.id}`;
  mkdirSync(join(deps.dataDir, 'worktrees'), { recursive: true });
  const branchExists =
    (await git.try(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoDir)).code ===
    0;
  let baseSha = String((rc.run.checkpoint as { base_sha?: string }).base_sha ?? '');
  if (branchExists) {
    if (!existsSync(join(worktree, '.git'))) {
      await git(['worktree', 'prune'], repoDir);
      await git(['worktree', 'add', worktree, branch], repoDir);
    }
    if (!baseSha)
      baseSha = await git(['merge-base', 'HEAD', `origin/${repo.default_branch}`], worktree);
  } else {
    baseSha = await git(['rev-parse', `origin/${repo.default_branch}`], repoDir);
    await git(
      ['worktree', 'add', worktree, '-b', branch, `origin/${repo.default_branch}`],
      repoDir,
    );
  }
  await mergeCheckpoint(deps.db, deps.clock, rc.run.id, { base_sha: baseSha });
  return { git, repo, repoName, repoDir, worktree, branch, baseSha };
}

/** Runs a repository command (install, test, lint) in the worktree with the restricted environment. */
export async function repoCommand(rc: RunContext, ws: Workspace, line: string) {
  return runShell(line, {
    cwd: ws.worktree,
    env: restrictedEnv(),
    timeoutSeconds: rc.deps.config.platform().check_timeout_seconds,
  });
}

/** Starts the seat for one step, records seat_usage and the run step. */
export async function invokeSeat(
  rc: RunContext,
  ws: Workspace,
  step: SeatStep,
  prompt: string,
  vars?: Record<string, string>,
): Promise<SeatResult> {
  const { deps } = rc;
  const r = await runSeat(step.config, {
    worktree: ws.worktree,
    effort: step.effort,
    prompt,
    vars,
  });
  await deps.db.query(
    `insert into seat_usage (run_id, business_id, agent_id, seat, effort, tokens_in, tokens_out, wall_seconds, exit_code)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      rc.run.id,
      rc.business.id,
      rc.agent.id,
      step.seat,
      step.effort,
      r.tokensIn,
      r.tokensOut,
      r.wallSeconds,
      r.exitCode,
    ],
  );
  await recordStep(deps.db, deps.clock, rc.run.id, {
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
  });
  return r;
}

/** Seat loop step 7: why an attempt failed, or null if it produced a change and printed RESULT: done. */
export async function seatFailure(ws: Workspace, r: SeatResult): Promise<string | null> {
  if (r.timedOut) return 'the seat timed out';
  if (r.exitCode !== 0) return `the seat exited with code ${r.exitCode}`;
  const blocked = /^RESULT: blocked(.*)$/m.exec(r.output);
  if (blocked) return `the seat reported blocked:${blocked[1]}`;
  if (!/^RESULT: done\s*$/m.test(r.output)) return 'the seat output has no RESULT: done line';
  const status = await ws.git(['status', '--porcelain'], ws.worktree);
  if (!status.trim()) return 'the seat made no change';
  return null;
}

/** Seat loop step 8: install again and commit everything. Returns the new head SHA. */
export async function commitAll(rc: RunContext, ws: Workspace): Promise<string> {
  const install = await repoCommand(rc, ws, ws.repo.install_command);
  if (install.code !== 0) throw new Error(`install_command failed: ${install.output.slice(-2000)}`);
  // .fanout/ holds spawn_status batches for the seat; it is never committed.
  await ws.git(['add', '-A', '--', '.', ':(exclude).fanout'], ws.worktree);
  const staged = await ws.git(['status', '--porcelain'], ws.worktree);
  if (staged.trim()) {
    await ws.git(
      [
        '-c',
        'user.name=platform-engineer',
        '-c',
        'user.email=engineer@platform.invalid',
        'commit',
        '-q',
        '-m',
        `${rc.ticket.id}: ${rc.ticket.title}`,
        `--author=${ENGINEER_AUTHOR}`,
      ],
      ws.worktree,
    );
  }
  return ws.git(['rev-parse', 'HEAD'], ws.worktree);
}

export async function pushBranch(ws: Workspace): Promise<void> {
  await ws.git(['push', '--force-with-lease', 'origin', `${ws.branch}:${ws.branch}`], ws.worktree);
}

/** Seat loop step 9: open the pull request (unless one is already recorded) and store it in the checkpoint. */
export async function openPullRequest(rc: RunContext, ws: Workspace, headSha: string) {
  const cp = rc.run.checkpoint as { pr_number?: number; pr_url?: string };
  const fresh = await rc.deps.db.query('select checkpoint from runs where id = $1', [rc.run.id]);
  const stored = fresh.rows[0].checkpoint as { pr_number?: number; pr_url?: string };
  let pr = stored.pr_number ? { number: stored.pr_number, url: stored.pr_url! } : null;
  if (!pr && cp.pr_number) pr = { number: cp.pr_number, url: cp.pr_url! };
  if (!pr) {
    const prev = await rc.deps.db.query(
      `select checkpoint from runs where ticket_id = $1 and checkpoint ? 'pr_number' order by created_at desc limit 1`,
      [rc.ticket.id],
    );
    const p = prev.rows[0]?.checkpoint as { pr_number?: number; pr_url?: string } | undefined;
    if (p?.pr_number) {
      const existing = await rc.deps.githost
        .getPullRequest(repoSlug(ws.repo.git_url), p.pr_number)
        .catch(() => null);
      if (existing?.state === 'open') pr = { number: p.pr_number, url: p.pr_url! };
    }
  }
  if (!pr)
    pr = await rc.deps.githost.openPullRequest({
      repo: repoSlug(ws.repo.git_url),
      head: ws.branch,
      base: ws.repo.default_branch,
      title: rc.ticket.title,
      body: `Ticket: ${rc.ticket.id}\n\n${rc.meta.definition_of_done}`,
    });
  await mergeCheckpoint(rc.deps.db, rc.deps.clock, rc.run.id, {
    pr_number: pr.number,
    pr_url: pr.url,
    head_sha: headSha,
    base_sha: ws.baseSha,
  });
  return pr;
}

/** The seat prompt: the context, then the fixed seat_pull_request.md template, then any feedback. */
export function seatPrompt(rc: RunContext, feedback?: string): string {
  return [rc.context, rc.deps.config.prompt('seat_pull_request.md'), feedback]
    .filter(Boolean)
    .join('\n\n');
}

/** Kind seat_loop, first version: one attempt and no reviews. */
/** the diff artifact of a seat run (git diff origin/<default>...HEAD). */
export async function saveSeatDiff(rc: RunContext, ws: Workspace, step: SeatStep) {
  const { saveArtifact } = await import('../review/artifacts.js');
  const diff = await ws.git(['diff', `origin/${ws.repo.default_branch}...HEAD`], ws.worktree);
  const stat = await ws.git(
    ['diff', '--stat', `origin/${ws.repo.default_branch}...HEAD`],
    ws.worktree,
  );
  const lastStat = stat.trim().split('\n').pop() ?? '';
  return saveArtifact(rc.deps.db, rc.deps.dataDir, {
    business: rc.business,
    ticket_id: rc.ticket.id,
    run_id: rc.run.id,
    kind: 'diff',
    content: diff.endsWith('\n') ? diff : `${diff}\n`,
    summary: `${rc.ticket.title} ${lastStat.trim()}`.trim(),
    author_model: `seat:${step.seat}`,
    author_vendor: step.config.vendor,
  });
}
