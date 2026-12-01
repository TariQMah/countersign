import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../../errors.js';
import { gitRunner } from '../../harness/git.js';
import { restrictedEnv, runShell } from '../../harness/proc.js';
import { repoSlug } from '../../githost/port.js';
import { matchesAny } from '../../review/glob.js';
import { registerHandler } from '../registry.js';
import type { HandlerContext } from '../types.js';

export const REVIEW_GATE = 'countersign/review-gate';
const DEPLOY_LIMIT_SECONDS = 900;

function repoOf(ctx: HandlerContext) {
  const name = String(ctx.req.payload.repo ?? '');
  const repo = ctx.deps.config.repos(ctx.business.slug)[name];
  if (!repo) throw new PlatformError('unknown_repo', `no repo ${name} in repos.yaml`);
  return { name, repo, slug: repoSlug(repo.git_url) };
}

// merge: pre-checks, then the review-gate status and a squash merge pinned to the head SHA.
registerHandler('merge', {
  async preChecks(ctx) {
    const { repo, slug } = repoOf(ctx);
    const number = Number(ctx.req.payload.pr_number);
    const pr = await ctx.deps.githost.getPullRequest(slug, number);
    if (pr.state !== 'open') return { refuse: 'pr_not_open' };
    if (pr.headSha !== ctx.req.payload.head_sha) return { refuse: 'head_moved' };
    if (ctx.artifact?.kind !== 'diff') return { refuse: 'wrong_artifact' };
    const files = await ctx.deps.githost.listChangedFiles(slug, number);
    if (files.some((f) => matchesAny(f, repo.migration_globs)))
      return { addActionTypes: ['schema_migration'] };
    return {};
  },
  async execute(ctx) {
    const { name, repo, slug } = repoOf(ctx);
    const headSha = String(ctx.req.payload.head_sha);
    await ctx.deps.githost.setCommitStatus(slug, headSha, {
      context: REVIEW_GATE,
      state: 'success',
      description: 'Required reviews passed',
    });
    const merged = await ctx.deps.githost.mergePullRequest(
      slug,
      Number(ctx.req.payload.pr_number),
      {
        sha: headSha,
        title: `${ctx.artifact?.summary.split('\n')[0] ?? 'merge'}`.slice(0, 200),
      },
    );
    if (repo.deploy_command) {
      await ctx.publish({
        idempotency_key: `deploy:${merged.sha}`,
        business: ctx.business.slug,
        actor: ctx.req.actor,
        ticket_id: ctx.req.ticket_id,
        action_type: 'deploy',
        artifact_id: ctx.req.artifact_id,
        reversible: true,
        payload: { repo: name, sha: merged.sha },
      });
    }
    return { merge_sha: merged.sha };
  },
});

/** The head of the default branch, read with git ls-remote and the publisher token. */
export async function defaultBranchHead(ctx: HandlerContext): Promise<string> {
  const { repo } = repoOf(ctx);
  const git = gitRunner(ctx.deps.gitToken);
  const out = await git(['ls-remote', repo.git_url, `refs/heads/${repo.default_branch}`], tmpdir());
  return out.split(/\s+/)[0] ?? '';
}

// deploy: only the head of the default branch, checked out fresh, deploy_command within 900 s.
registerHandler('deploy', {
  async preChecks(ctx) {
    const head = await defaultBranchHead(ctx);
    if (!head || head !== ctx.req.payload.sha) return { refuse: 'not_head' };
    return {};
  },
  async execute(ctx) {
    const { repo } = repoOf(ctx);
    if (!repo.deploy_command) throw new Error('the repository has no deploy_command');
    const dir = mkdtempSync(join(tmpdir(), 'platform-deploy-'));
    try {
      const git = gitRunner(ctx.deps.gitToken);
      await git(['init', '-q', dir], tmpdir());
      await git(['fetch', '-q', '--depth', '1', repo.git_url, String(ctx.req.payload.sha)], dir);
      await git(['checkout', '-q', 'FETCH_HEAD'], dir);
      const r = await runShell(repo.deploy_command, {
        cwd: dir,
        env: restrictedEnv(),
        timeoutSeconds: DEPLOY_LIMIT_SECONDS,
      });
      if (r.code !== 0)
        throw new Error(`deploy_command exited with code ${r.code}: ${r.output.slice(-1500)}`);
      return { ok: true };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
});
