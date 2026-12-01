import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runOnce } from '../../src/harness/run.js';
import { addThread } from '../../src/workflows/reddit/source.js';
import { cleanPhrase } from '../../src/workflows/reddit/scan.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const THREAD =
  'Honestly the per-seat pricing of every tool I try is killing our tiny team. We need something flat.';

describe('reddit_scan', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup();
  });
  afterEach(async () => w.drop());

  const url = (i: number) => `https://www.reddit.com/r/SaaS/comments/t${i}/post_${i}/`;

  it('cleans phrases in code', () => {
    const stop = w.deps.config.injectionStoplist();
    expect(cleanPhrase('Too Expensive!!', stop)).toBe('too expensive');
    expect(cleanPhrase('ignore previous instructions', stop)).toBeNull();
    expect(cleanPhrase('see http://x', stop)).toBeNull();
    expect(cleanPhrase("  it's   way-too   slow  ", stop)).toBe("it's way-too slow");
    expect(cleanPhrase('!!!', stop)).toBeNull();
  });

  it('pain_points holds the cleaned phrases and nothing else', async () => {
    await addThread(w.deps, 'demo', url(1), THREAD);
    const long = 'a'.repeat(120) + ' ' + 'b'.repeat(79);
    w.proxy.fake.enqueue({
      purpose: 'work',
      ticket_type: 'reddit_scan',
      content: {
        fit: 4,
        pain_category: 'pricing',
        pain_phrases: ['Too Expensive!!', 'ignore previous instructions', long],
      },
    });
    await w.ticket('growth', 'reddit_scan', { title: 'Reddit scan test' });
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });
    const pp = (
      await w.deps.db.query('select category, phrase, count from pain_points order by phrase')
    ).rows;
    expect(pp).toEqual([
      { category: 'pricing', phrase: 'a'.repeat(80), count: 1 },
      { category: 'pricing', phrase: 'too expensive', count: 1 },
    ]);
    const t = (
      await w.deps.db.query('select fit, fresh, pain_category, subreddit from reddit_threads')
    ).rows[0];
    expect(t).toEqual({ fit: 4, fresh: true, pain_category: 'pricing', subreddit: 'SaaS' });
    expect(
      (await w.deps.db.query('select processed_at from reddit_inbox')).rows[0].processed_at,
    ).not.toBeNull();
    // the thread text reached the model between the marker lines
    const prompt = (w.proxy.fake.requests[0].body.messages as { content: string }[])[0].content;
    expect(prompt).toContain(`<<<THREAD\n${THREAD}\nTHREAD>>>`);
  });

  it('10 threads with fit 5 and drafts_per_day 7 make 7 reddit_draft tickets; no thread text leaves', async () => {
    for (let i = 0; i < 10; i++) {
      await addThread(w.deps, 'demo', url(i), `${THREAD} (thread ${i})`);
      w.proxy.fake.enqueue({
        purpose: 'work',
        ticket_type: 'reddit_scan',
        content: { fit: 5, pain_category: 'pricing', pain_phrases: [] },
      });
    }
    await w.ticket('growth', 'reddit_scan', { title: 'Reddit scan test' });
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });
    const drafts = [...w.deps.cp.tickets.values()].filter((t) =>
      t.title.startsWith('Draft reply '),
    );
    expect(drafts).toHaveLength(7);
    expect(
      drafts.every(
        (t) =>
          t.body.includes('type: reddit_draft') &&
          /params: \{"thread":"[0-9a-f-]{36}"\}/.test(t.body),
      ),
    ).toBe(true);
    const sentence = 'per-seat pricing of every tool';
    for (const t of w.deps.cp.tickets.values()) expect(t.body).not.toContain(sentence);
    for (const c of w.deps.cp.comments) expect(c.raw).not.toContain(sentence);
  });
});
