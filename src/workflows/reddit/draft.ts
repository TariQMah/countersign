import { RunSignal } from '../../harness/escalation.js';
import { getArtifact, readArtifact } from '../../review/artifacts.js';
import { taggedLink } from '../../sites/links.js';
import { registerCallSpec } from '../calls.js';
import { registerWorkflow } from '../index.js';

export const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply_text', 'mentions_product', 'rule_summary'],
  properties: {
    reply_text: { type: 'string' },
    mentions_product: { type: 'boolean' },
    rule_summary: { type: 'string', maxLength: 200 },
  },
};
registerCallSpec('reddit_draft', 'draft', {
  prompt_file: 'reddit_draft.md',
  response_schema: DRAFT_SCHEMA,
  checked: (parsed, vars, ctx) => {
    const d = parsed as Draft;
    const sub = ctx.config.reddit(ctx.business).subreddits[String(vars.subreddit ?? '')];
    return { text: d.reply_text, extra: { subreddit: sub, mentions_product: d.mentions_product } };
  },
});

const THREAD_CHARS = 6000;

interface Draft {
  reply_text: string;
  mentions_product: boolean;
  rule_summary: string;
}

// reddit_draft: a workflow with no tools. Its only outputs are the three schema fields.
registerWorkflow('reddit_draft', async (ctx) => {
  const { rc } = ctx;
  const { deps, business } = rc;
  const threadId = String(ctx.params.thread ?? '');
  const thread = (
    await deps.db.query('select * from reddit_threads where id = $1 and business_id = $2', [
      threadId,
      business.id,
    ])
  ).rows[0];
  if (!thread) throw new RunSignal('cancel', `no reddit thread ${threadId}`);
  const text = readArtifact(
    deps.dataDir,
    await getArtifact(deps.db, thread.body_artifact_id),
  ).content;
  const reddit = deps.config.reddit(business.slug);
  const sub = reddit.subreddits[thread.subreddit];
  if (!sub) throw new RunSignal('cancel', `subreddit ${thread.subreddit} is no longer configured`);
  const cfg = deps.config.business(business.slug);
  const tagged = sub.allow_links
    ? taggedLink(deps.config, {
        business: business.slug,
        source: 'reddit',
        campaign: `reddit-${thread.subreddit.toLowerCase().replace(/_/g, '-')}`.slice(0, 40),
        content: thread.id.slice(0, 8),
      })
    : '';
  const vars = {
    handbook: deps.config.businessFile(business.slug, 'handbook.md') ?? '',
    product_one_liner: cfg.product_one_liner,
    subreddit: thread.subreddit,
    subreddit_rules: sub.rules,
    allow_product_mention: sub.allow_product_mention ? 'yes' : 'no',
    tagged_url: tagged,
    thread_text: text.slice(0, THREAD_CHARS),
  };
  const checked = (p: unknown) => {
    const d = p as Draft;
    return { text: d.reply_text, extra: { subreddit: sub, mentions_product: d.mentions_product } };
  };

  let feedback: string | undefined;
  let fromStep = 0;
  let reasons: string[] = [];
  for (let round = 0; round < 2; round++) {
    const r = await ctx.call({
      call: 'draft',
      prompt_file: 'reddit_draft.md',
      vars,
      response_schema: DRAFT_SCHEMA,
      checked,
      feedback,
      from_step: fromStep,
    });
    const draft = r.parsed as Draft;
    const artifact = await ctx.artifact({
      kind: 'text',
      content: draft.reply_text,
      summary: draft.rule_summary,
      author_model: r.model,
      author_vendor: r.vendor,
      checked: checked(draft),
    });
    const l1 = await ctx.review('L1', artifact);
    if (l1.verdict === 'pass') {
      await ctx.once('draft-row', async () => {
        await deps.db.query(
          `insert into reddit_drafts (business_id, reddit_thread_id, ticket_id, artifact_id, status, mentions_product, tagged_url)
           values ($1, $2, $3, $4, 'drafted', $5, $6)`,
          [
            business.id,
            thread.id,
            rc.ticket.id,
            artifact.id,
            draft.mentions_product,
            tagged || null,
          ],
        );
        return true;
      });
      return { ticketStatus: 'awaiting_owner', summary: `draft ready for r/${thread.subreddit}` };
    }
    reasons = l1.reasons;
    feedback = `A reviewer rejected your previous reply:\n- ${l1.reasons.join('\n- ')}`;
    fromStep = r.step + 1;
    if (fromStep >= (rc.type.calls?.draft.escalation.length ?? 0)) break;
  }
  // on_fail: cancel. The ticket is cancelled with the reasons, and nothing is escalated.
  throw new RunSignal('cancel', `the draft did not pass review: ${reasons.join('; ')}`);
});
