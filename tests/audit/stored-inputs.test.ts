import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runOnce } from '../../src/harness/run.js';
import { addThread } from '../../src/workflows/reddit/source.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

describe('stored inputs', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup();
  });
  afterEach(async () => w.drop());

  it('ctx.call stores the vars of every call beside its result', async () => {
    await addThread(
      w.deps,
      'demo',
      'https://www.reddit.com/r/SaaS/comments/v1/x/',
      'Pricing is hard.',
    );
    w.proxy.fake.enqueue({
      purpose: 'work',
      ticket_type: 'reddit_scan',
      content: { fit: 2, pain_category: 'pricing', pain_phrases: [] },
    });
    await w.ticket('growth', 'reddit_scan');
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });
    const cp = (await w.deps.db.query('select checkpoint from runs')).rows[0].checkpoint;
    const call = cp.calls['score#1'];
    expect(call.parsed).toMatchObject({ fit: 2 });
    expect(call.vars).toMatchObject({ subreddit: 'SaaS' });
    expect(JSON.stringify(call.vars)).toContain('Pricing is hard.');
  });
});
