import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runOnce } from '../../src/harness/run.js';
import { handleCommand } from '../../src/notifier/commands.js';
import { runJob } from '../../src/scheduler/runner.js';
import { redditStats } from '../../src/workflows/reddit/stats.js';
import { pass } from '../helpers/review.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const HELP =
  'With three customers, anchor the price on the value to them rather than on your costs. ' +
  'Ask each of them what the tool saves them in hours per month, and what they would pay if it ' +
  'went away tomorrow. Then quote the next five prospects two different price points and see ' +
  'which one closes. Write down every objection; they tell you more than the yes answers do.';

describe('reddit desk end to end', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup({ now: '2026-12-01T08:00:00Z' });
  });
  afterEach(async () => w.drop());

  it('thread → scan → draft → digest → /posted → stats, and no publish_actions row', async () => {
    const d = w.deps;
    expect(
      await handleCommand(
        d,
        '/thread demo https://www.reddit.com/r/SaaS/comments/q1/pricing/\nHow should I price with three customers?',
      ),
    ).toMatch(/added/);
    await runJob(d, 'reddit:scan');
    w.proxy.fake.enqueue(
      {
        purpose: 'work',
        ticket_type: 'reddit_scan',
        content: { fit: 5, pain_category: 'pricing', pain_phrases: ['pricing is guesswork'] },
      },
      {
        purpose: 'work',
        ticket_type: 'reddit_draft',
        content: {
          reply_text: HELP,
          mentions_product: false,
          rule_summary: 'No links, no mention.',
        },
      },
      { purpose: 'l1', content: pass() },
    );
    expect(await runOnce(d, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });
    expect(await runOnce(d, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });

    d.setNow('2026-12-01T09:00:00Z');
    await runJob(d, 'reddit:digest');
    const digest = (
      await d.db.query("select body from notifications where kind = 'digest' order by created_at")
    ).rows;
    expect(digest).toHaveLength(2);
    const prefix = digest[1].body.slice(0, 8);
    expect(await handleCommand(d, `/posted ${prefix}`)).toBe(`posted ${prefix}`);

    const s = await redditStats(d, 'demo', 7);
    expect(s).toMatchObject({ threads_scored: 1, drafts_created: 1, drafts_posted: 1 });
    expect(s.top_pain_points).toEqual([
      { category: 'pricing', phrase: 'pricing is guesswork', count: 1 },
    ]);
    expect((await d.db.query('select count(*)::int as n from publish_actions')).rows[0].n).toBe(0);
  });
});
