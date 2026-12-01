import { publisherClient, type PublisherClient } from '../publisher/client.js';
import { runL0 } from '../review/l0.js';
import { runL1, runL3, type ReviewDeps, type ReviewTarget } from '../review/reviewer.js';
import { requiredLevels } from '../review/required.js';
import { changedPaths } from '../review/diff.js';
import { startToolServer } from '../tools/server.js';
import { auditNoSearch } from '../warehouse/index.js';
import { matchesAny } from '../review/glob.js';
import { llmClient } from '../llmproxy/client.js';
import { readArtifact } from '../review/artifacts.js';
import { assertRunCeiling, checkBusiness } from './escalation.js';
import { recordRead, recordStep, setRunFields } from './records.js';
import type { RunContext, RunOutcome } from './run.js';
import {
  commitAll,
  invokeSeat,
  openPullRequest,
  prepareWorkspace,
  pushBranch,
  repoCommand,
  saveSeatDiff,
  seatFailure,
  seatPrompt,
  seatSteps,
} from './seat-loop.js';
import { computeTier } from './tier.js';

/**
 * Kind seat_loop, full version. After a seat attempt that produced changes and printed
 * RESULT: done: commit and save the diff, run the L0 checks (a failure climbs the escalation list),
 * push and open the pull request, store the tier, run L1 then L3 (one revision round), re-read the
 * comments, and ask the publisher to merge.
 */
export async function runSeatLoopFull(rc: RunContext): Promise<RunOutcome> {
  const { deps } = rc;
  const publisher: PublisherClient = deps.publisher ?? publisherClient();
  const reviewDeps: ReviewDeps = {
    db: deps.db,
    config: deps.config,
    clock: deps.clock,
    llm: deps.llm ?? llmClient(),
    dataDir: deps.dataDir,
  };
  const ws = await prepareWorkspace(rc);
  // the run's tool endpoint, passed to the seat through mcp_args.
  const tools = await startToolServer({
    deps: { ...deps, llm: reviewDeps.llm },
    business: rc.business,
    agent: rc.agent.slug,
    runId: rc.run.id,
    ticketId: rc.ticket.id,
    ticketType: rc.meta.ticket_type,
    worktree: ws.worktree,
  });
  try {
    return await afterWorkspace(rc, ws, publisher, reviewDeps, {
      tool_url: tools.url,
      tool_token: tools.token,
    });
  } finally {
    await tools.close();
  }
}

async function afterWorkspace(
  rc: RunContext,
  ws: Awaited<ReturnType<typeof prepareWorkspace>>,
  publisher: PublisherClient,
  reviewDeps: ReviewDeps,
  toolVars: Record<string, string>,
): Promise<RunOutcome> {
  const { deps } = rc;
  const install = await repoCommand(rc, ws, ws.repo.install_command);
  if (install.code !== 0)
    return {
      status: 'failed',
      summary: 'install failed',
      escalate: `install_command failed: ${install.output.slice(-1000)}`,
    };
  const steps = seatSteps(rc);
  if (!steps.length)
    return {
      status: 'failed',
      summary: 'no seat',
      escalate: 'no seat in the escalation list exists in seats.yaml',
    };
  const maxRevisions = deps.config.platform().max_revisions;
  let i = rc.run.attempt_index;
  let revisions = rc.run.revision_count;
  let feedback: string | undefined;

  while (i < steps.length) {
    const step = steps[i];
    await setRunFields(deps.db, deps.clock, rc.run.id, { attempt_index: i });
    await assertRunCeiling(rc);
    const result = await invokeSeat(rc, ws, step, seatPrompt(rc, feedback), toolVars);
    if (result.capped) {
      let j = i + 1;
      while (j < steps.length && steps[j].seat === step.seat) j++;
      if (j >= steps.length)
        return { status: 'failed', summary: 'seat_capped', escalate: 'seat_capped' };
      i = j;
      feedback = undefined;
      continue;
    }
    const failure = await seatFailure(ws, result);
    if (failure) {
      feedback = `Previous attempt failed:\n${`${failure}\n${result.output}`.slice(-4000)}`;
      i++;
      continue;
    }

    // 1. Install, commit and save the diff artifact.
    const headSha = await commitAll(rc, ws);
    const artifact = await saveSeatDiff(rc, ws, step);
    const diff = readArtifact(deps.dataDir, artifact).content;
    // a new script written without searching the warehouse first is flagged.
    await auditNoSearch(deps.db, { id: rc.run.id, business_id: rc.business.id }, diff);

    // 2. L0 checks; a failure climbs the escalation list with the reasons.
    const l0 = await runL0(deps.db, {
      artifact,
      type: rc.type,
      checked: { text: diff },
      business: checkBusiness(rc),
      worktree: ws.worktree,
      repo: ws.repo,
      timeoutSeconds: deps.config.platform().check_timeout_seconds,
    });
    const l0Fail = l0.filter((r) => !r.result.pass);
    if (l0Fail.length) {
      feedback = `Previous attempt failed:\n${l0Fail
        .map((r) => `${r.name}: ${r.result.reasons.join('\n')}`)
        .join('\n')
        .slice(-4000)}`;
      i++;
      continue;
    }

    // 3. Push and open the pull request if none exists.
    await pushBranch(ws);
    const before = (await deps.db.query('select checkpoint from runs where id = $1', [rc.run.id]))
      .rows[0].checkpoint;
    const pr = await openPullRequest(rc, ws, headSha);
    if (!before.pr_number) await deps.cp.addComment(rc.ticket.id, 'system', `PR: ${pr.url}`);

    // 4. Tier, with schema_migration when the diff changes a migration path.
    const actionTypes = [...rc.type.action_types];
    if (changedPaths(diff).some((p) => matchesAny(p, ws.repo.migration_globs)))
      actionTypes.push('schema_migration');
    const tier = computeTier(deps.config.tiers(), {
      actionTypes,
      visibility: rc.type.visibility,
      reversible: true,
      costMusd: 0,
    });
    await deps.db.query('update ticket_meta set tier = $2, updated_at = $3 where ticket_id = $1', [
      rc.ticket.id,
      tier,
      deps.clock(),
    ]);

    // 5. L1, then L3 if required. Stop at the first fail.
    const levels = requiredLevels(rc.type, artifact, tier);
    const target: ReviewTarget = {
      business: rc.business,
      artifact,
      ticketType: rc.meta.ticket_type,
      agent: rc.agent.slug,
      dataClass: rc.type.data_class,
      dod: rc.meta.definition_of_done,
      runId: rc.run.id,
      onCall: async (r) =>
        recordStep(deps.db, deps.clock, rc.run.id, {
          tokensIn: r ? r.usage.in + r.usage.cached : 0,
          tokensOut: r ? r.usage.out + r.usage.reasoning : 0,
          costMusd: r?.cost_musd ?? 0,
        }),
    };
    let rejected: string[] | null = null;
    if (levels.includes('L1')) {
      const r = await runL1(reviewDeps, target);
      if (r.verdict === 'fail') rejected = r.reasons;
    }
    if (!rejected && levels.includes('L3')) {
      const r = await runL3(reviewDeps, target);
      if (r.verdict === 'fail') rejected = r.reasons;
    }

    // 6. A rejection: one revision round at the same step, then escalate.
    if (rejected) {
      revisions++;
      await setRunFields(deps.db, deps.clock, rc.run.id, { revision_count: revisions });
      if (revisions > maxRevisions)
        return {
          status: 'failed',
          summary: 'review rejected',
          escalate: `reviewer rejected the change: ${rejected.join('; ')}`,
        };
      feedback = `A reviewer rejected the change:\n- ${rejected.join('\n- ')}`;
      continue;
    }

    // 7. Read before acting: new comments (other than the platform's own) end this run.
    const read = await deps.db.query(
      'select last_read_message_id from message_reads where ticket_id = $1 and actor = $2',
      [rc.ticket.id, rc.agent.slug],
    );
    const lastRead = read.rows[0]?.last_read_message_id ?? '';
    const comments = await deps.cp.listComments(rc.ticket.id);
    const idx = lastRead ? comments.findIndex((c) => c.id === lastRead) : -1;
    const unseen = comments
      .slice(idx + 1)
      .filter((c) => c.author !== 'system' && c.author !== rc.agent.slug);
    if (unseen.length)
      return {
        status: 'succeeded',
        ticketStatus: 'open',
        summary: 'new comments, continuing in next run',
      };
    await recordRead(deps, rc.ticket.id, rc.agent.slug, comments);

    // 8. Ask the publisher to merge.
    const res = await publisher.publish({
      idempotency_key: `merge:${rc.ticket.id}:${artifact.sha256}`,
      business: rc.business.slug,
      actor: rc.agent.slug,
      ticket_id: rc.ticket.id,
      action_type: 'merge',
      artifact_id: artifact.id,
      reversible: true,
      payload: { repo: ws.repoName, pr_number: pr.number, head_sha: headSha },
    });

    // 9. The result.
    if (res.status === 'executed')
      return { status: 'succeeded', ticketStatus: 'done', summary: `merged ${pr.url}` };
    if (res.status === 'awaiting_owner')
      return {
        status: 'succeeded',
        ticketStatus: 'awaiting_owner',
        summary: `merge awaiting owner approval ${res.approval_id?.slice(0, 8) ?? ''}`,
      };
    return {
      status: 'failed',
      summary: `merge ${res.status}`,
      escalate: `merge ${res.status}: ${res.reason ?? ''}`,
    };
  }
  return {
    status: 'failed',
    summary: 'escalation list exhausted',
    escalate: `every attempt failed. ${feedback ?? ''}`.slice(0, 3000),
  };
}
