import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFrontMatter } from '../../src/harness/frontmatter.js';
import type { PublisherDeps } from '../../src/publisher/types.js';
import { saveArtifact, type ArtifactRow } from '../../src/review/artifacts.js';
import { insertReview } from '../../src/review/reviews.js';
import { FakeGitHost } from '../../src/testing/fake-githost.js';
import type { TestDeps } from './deps.js';

export function publisherDeps(
  d: TestDeps,
  githost = new FakeGitHost(),
): PublisherDeps & { githost: FakeGitHost } {
  return {
    db: d.db,
    config: d.config,
    clock: d.clock,
    cp: d.cp,
    githost,
    dataDir: mkdtempSync(join(tmpdir(), 'pub-data-')),
  };
}

/** A pull_request ticket with its ticket_meta row (tier 1). */
export async function prTicket(d: TestDeps): Promise<string> {
  const t = await d.cp.createTicket({
    businessSlug: 'demo',
    agent: 'engineer',
    title: 'Add HELLO.md',
    body: buildFrontMatter({ type: 'pull_request', repo: 'product', dod: 'hello' }),
  });
  const b = (await d.db.query('select id from businesses')).rows[0].id;
  const a = (await d.db.query("select id from agents where slug = 'engineer'")).rows[0].id;
  await d.db.query(
    `insert into ticket_meta (ticket_id, business_id, agent_id, ticket_type, tier, repo, goal_ref, definition_of_done, status)
     values ($1, $2, $3, 'pull_request', 1, 'product', 'business', 'hello', 'in_review')`,
    [t.id, b, a],
  );
  return t.id;
}

export async function diffArtifact(
  d: TestDeps,
  p: PublisherDeps,
  ticketId: string,
  content = 'diff --git a/HELLO.md b/HELLO.md\n+hello\n',
): Promise<ArtifactRow> {
  const business = (await d.db.query('select id, slug from businesses')).rows[0];
  return saveArtifact(d.db, p.dataDir, {
    business,
    ticket_id: ticketId,
    kind: 'diff',
    content,
    summary: 'Add HELLO.md 1 file changed',
    author_model: 'seat:codex',
    author_vendor: 'openai',
  });
}

/** Passing L0 rows for every pull_request check, plus L1 and L3. */
export async function passReviews(
  d: TestDeps,
  a: ArtifactRow,
  levels: ('L0' | 'L1' | 'L3')[] = ['L0', 'L1', 'L3'],
) {
  if (levels.includes('L0'))
    for (const c of d.config.agentModels('demo', 'engineer').pull_request.checks)
      await insertReview(d.db, {
        artifact: a,
        level: 'L0',
        reviewer: `l0:${c}`,
        verdict: 'pass',
        reasons: [],
      });
  if (levels.includes('L1'))
    await insertReview(d.db, {
      artifact: a,
      level: 'L1',
      reviewer: 'haiku-5.5',
      reviewerVendor: 'anthropic',
      verdict: 'pass',
      reasons: [],
    });
  if (levels.includes('L3'))
    await insertReview(d.db, {
      artifact: a,
      level: 'L3',
      reviewer: 'gemini-4-neon',
      reviewerVendor: 'google',
      verdict: 'pass',
      reasons: [],
    });
}

/** Records that the actor has read every comment on the ticket (as the harness does). */
export async function markRead(d: TestDeps, ticketId: string, actor = 'engineer') {
  const comments = await d.cp.listComments(ticketId);
  await d.db.query(
    `insert into message_reads (ticket_id, actor, last_read_message_id, read_at) values ($1, $2, $3, now())
     on conflict (ticket_id, actor) do update set last_read_message_id = $3, read_at = now()`,
    [ticketId, actor, comments.length ? comments[comments.length - 1].id : ''],
  );
}

export async function openPr(p: { githost: FakeGitHost }, files: string[] = ['HELLO.md']) {
  const pr = await p.githost.openPullRequest({
    repo: 'OWNER/product',
    head: `t/x-${p.githost.prs.length + 1}`,
    base: 'main',
    title: 't',
    body: 'b',
  });
  const stored = p.githost.prs[pr.number - 1];
  stored.files = files;
  return stored;
}

export const mergeReq = (
  ticketId: string,
  artifactId: string,
  pr: { number: number; headSha: string },
  sha: string,
) => ({
  idempotency_key: `merge:${ticketId}:${sha}`,
  business: 'demo',
  actor: 'engineer',
  ticket_id: ticketId,
  action_type: 'merge' as const,
  artifact_id: artifactId,
  reversible: true,
  payload: { repo: 'product', pr_number: pr.number, head_sha: pr.headSha },
});
