import type { Deps } from '../../cli/deps.js';
import { resolveId } from '../../db/entities.js';
import { withTx } from '../../db/pool.js';
import { PlatformError } from '../../errors.js';
import { setTicketStatus } from '../../harness/tickets.js';
import { getArtifact } from '../../review/artifacts.js';
import { insertReview } from '../../review/reviews.js';

export interface RedditDecision {
  draft_id: string;
  status: 'posted' | 'skipped';
  posted_edited: boolean | null;
  ticket_id: string;
}

/**
 * The owner's decision on a draft: posted (optionally after editing) or skipped. Records
 * an L4 review by the human and closes the ticket. The owner posts; the platform never does.
 */
export async function decideDraft(
  deps: Deps,
  idOrPrefix: string,
  decision: 'posted' | 'skipped',
  edited = false,
): Promise<RedditDecision> {
  const id = await resolveId(deps.db, 'reddit_drafts', 'id', idOrPrefix);
  const now = deps.clock();
  const out = await withTx(deps.db, async (tx) => {
    const d = (await tx.query('select * from reddit_drafts where id = $1 for update', [id]))
      .rows[0];
    if (d.status !== 'drafted' && d.status !== 'sent_to_owner')
      throw new PlatformError('already_decided', `draft ${id.slice(0, 8)} is already ${d.status}`);
    const postedEdited = decision === 'posted' ? edited : null;
    await tx.query(
      'update reddit_drafts set status = $2, posted_edited = $3, decided_at = $4 where id = $1',
      [id, decision, postedEdited, now],
    );
    await insertReview(tx, {
      artifact: await getArtifact(tx, d.artifact_id),
      level: 'L4',
      reviewer: 'human',
      verdict: decision === 'posted' ? 'pass' : 'fail',
      reasons: decision === 'posted' ? [] : ['skipped'],
    });
    return { draft_id: id, status: decision, posted_edited: postedEdited, ticket_id: d.ticket_id };
  });
  await setTicketStatus(
    deps.db,
    deps.cp,
    deps.clock,
    out.ticket_id,
    decision === 'posted' ? 'done' : 'cancelled',
  );
  return out;
}
