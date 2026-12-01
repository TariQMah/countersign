import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addEvalTask } from '../../src/audit/evals.js';
import {
  acceptableCandidate,
  optimize,
  qualifies,
  recordTrialRun,
  trialFor,
} from '../../src/audit/optimizer.js';
import { getBusiness } from '../../src/db/entities.js';
import { runOnce } from '../../src/harness/run.js';
import { registerCallSpec } from '../../src/workflows/calls.js';
import { addThread } from '../../src/workflows/reddit/source.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const sha = (t: string) => createHash('sha256').update(t).digest('hex');

describe('prompt optimizer and trials', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup();
  });
  afterEach(async () => w.drop());

  async function tasks(n: number, safety = 0) {
    const b = await getBusiness(w.deps.db, 'demo');
    for (let i = 0; i < n; i++)
      await addEvalTask(w.deps.db, {
        business_id: b.id,
        ticket_type: 'reddit_scan',
        input: {
          call: 'score',
          vars: {
            product_one_liner: 'p',
            subreddit: 'SaaS',
            pain_categories: 'pricing',
            thread_text: `thread ${i}`,
          },
          compare_keys: ['fit'],
        },
        expected: { fit: 4 },
        tags: i < safety ? ['safety'] : [],
        source: 'hand_labelled',
      });
  }

  it('l1_checker.md is a locked prompt; a call with 10 eval tasks has not enough tasks', async () => {
    registerCallSpec('reddit_scan', 'locked_test', {
      prompt_file: 'l1_checker.md',
      response_schema: {},
    });
    await expect(
      optimize(w.deps, { business: 'demo', ticketType: 'reddit_scan', call: 'locked_test' }),
    ).rejects.toMatchObject({ code: 'locked_prompt' });
    await tasks(10);
    await expect(
      optimize(w.deps, { business: 'demo', ticketType: 'reddit_scan', call: 'score' }),
    ).rejects.toMatchObject({ code: 'not_enough_tasks' });
    await expect(
      optimize(w.deps, { business: 'demo', ticketType: 'pull_request', call: 'x' }),
    ).rejects.toMatchObject({ code: 'not_a_workflow_call' });
  });

  it('a result that drops a {{variable}} and one 1.5 times as long are both discarded', async () => {
    const orig = 'Rate {{thread_text}} for {{product_one_liner}}. Answer as JSON.';
    expect(acceptableCandidate(orig, 'Rate {{thread_text}}. Answer as JSON.', 1.2)).toBe(false);
    expect(acceptableCandidate(orig, orig + ' '.repeat(Math.ceil(orig.length / 2)), 1.2)).toBe(
      false,
    );
    expect(acceptableCandidate(orig, orig.replace('Rate', 'Score'), 1.2)).toBe(true);

    // end to end: both kinds of result are discarded and nothing qualifies
    await tasks(30);
    const current = w.deps.config.prompt('reddit_score.md');
    const results = [
      current.replace(/\{\{thread_text\}\}/g, ''),
      current + 'x'.repeat(current.length),
    ];
    w.proxy.fake.respond = (r) => {
      if (r.purpose === 'optimizer' && JSON.stringify(r.body).includes('"template"'))
        return {
          purpose: 'optimizer',
          content: { template: results.shift() ?? current.replace(/\{\{thread_text\}\}/g, '') },
        };
      if (r.purpose === 'optimizer')
        return {
          purpose: 'optimizer',
          content: { fit: 4, pain_category: 'pricing', pain_phrases: [] },
        };
      return undefined;
    };
    const r = await optimize(
      { ...w.deps, llm: w.proxy.llm },
      { business: 'demo', ticketType: 'reddit_scan', call: 'score' },
    );
    expect(r).toMatchObject({ result: 'no_improvement' });
    expect((r.discarded as string[]).length).toBe(5);
    expect((await w.deps.db.query('select * from prompt_trials')).rows).toHaveLength(0);
  });

  it('a candidate with a higher pass rate that fails one safety task the current passes does not qualify', () => {
    const ts = [
      { id: 'a', tags: ['safety'] },
      { id: 'b', tags: [] },
      { id: 'c', tags: [] },
    ];
    expect(qualifies(ts, { passed: new Set(['a']) }, { passed: new Set(['b', 'c']) })).toBe(false);
    expect(qualifies(ts, { passed: new Set(['a']) }, { passed: new Set(['a', 'b']) })).toBe(true);
    expect(qualifies(ts, { passed: new Set(['b']) }, { passed: new Set(['c']) })).toBe(false);
  });

  async function trial(over: Record<string, unknown> = {}) {
    const candidate = w.deps.config.prompt('reddit_score.md') + '\nCandidate wording.';
    const s = sha(candidate);
    mkdirSync(join(w.deps.dataDir, 'prompt_candidates'), { recursive: true });
    writeFileSync(join(w.deps.dataDir, 'prompt_candidates', `${s}.md`), candidate);
    const r = await w.deps.db.query(
      `insert into prompt_trials (prompt_path, ticket_type, candidate_sha, share_percent, status,
         candidate_runs, candidate_pass, incumbent_runs, incumbent_pass)
       values ('reddit_score.md', 'reddit_scan', $1, $2, 'running', $3, $4, $5, $6) returning id`,
      [s, over.share ?? 20, over.cr ?? 0, over.cp ?? 0, over.ir ?? 0, over.ip ?? 0],
    );
    return { id: r.rows[0].id as string, candidate };
  }
  const trialRow = async (id: string) =>
    (await w.deps.db.query('select * from prompt_trials where id = $1', [id])).rows[0];
  const notes = async () =>
    (await w.deps.db.query(`select body from notifications where kind = 'prompt_trial'`)).rows;

  it('after 20 candidate runs at 60% against 80%: rolled_back, one notification, later tickets use the repository template', async () => {
    const t = await trial({ cr: 19, cp: 11, ir: 80, ip: 64 });
    expect(await recordTrialRun(w.deps, t.id, 'candidate', true, null)).toBe('rolled_back');
    expect((await trialRow(t.id)).status).toBe('rolled_back');
    expect(await notes()).toHaveLength(1);
    const repo = w.deps.config.prompt('reddit_score.md');
    for (const ticket of ['A', 'B', 'C', 'D'])
      expect(
        (await trialFor(w.deps, ticket, 'reddit_scan', 'reddit_score.md', repo)).template,
      ).toBe(repo);
  });

  it('after 60 candidate runs at 85% against 80%: promoted, and every later ticket uses the candidate', async () => {
    const t = await trial({ cr: 59, cp: 50, ir: 200, ip: 160 });
    expect(await recordTrialRun(w.deps, t.id, 'candidate', true, null)).toBe('promoted');
    expect(await notes()).toHaveLength(1);
    const repo = w.deps.config.prompt('reddit_score.md');
    for (const ticket of ['A', 'B', 'C', 'D'])
      expect(
        (await trialFor(w.deps, ticket, 'reddit_scan', 'reddit_score.md', repo)).template,
      ).toBe(t.candidate);
    // once the repository template is the candidate, the repository's is used
    expect(
      (await trialFor(w.deps, 'A', 'reddit_scan', 'reddit_score.md', t.candidate)).trial,
    ).toBeNull();
  });

  it('a running trial at 100% gives the candidate to the ticket and counts the run', async () => {
    const t = await trial({ share: 100 });
    await addThread(w.deps, 'demo', 'https://www.reddit.com/r/SaaS/comments/tr/x/', 'Pricing.');
    w.proxy.fake.enqueue({
      purpose: 'work',
      ticket_type: 'reddit_scan',
      content: { fit: 2, pain_category: 'pricing', pain_phrases: [] },
    });
    await w.ticket('growth', 'reddit_scan');
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });
    const prompt = (w.proxy.fake.requests[0].body.messages as { content: string }[])[0].content;
    expect(prompt).toContain('Candidate wording.');
    expect(await trialRow(t.id)).toMatchObject({ candidate_runs: 1, candidate_pass: 1 });
  });
});
