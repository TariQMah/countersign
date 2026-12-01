import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkConfig } from '../../src/config/check.js';
import { Config, ConfigError } from '../../src/config/loader.js';
import { runOnce } from '../../src/harness/run.js';
import { addThread } from '../../src/workflows/reddit/source.js';
import { editYaml, tempConfigDir } from '../helpers/deps.js';
import { pass } from '../helpers/review.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const THREAD = 'How do you price a B2B tool when you only have three customers so far?';
const HELP =
  'With three customers, anchor the price on the value to them rather than on your costs. ' +
  'Ask each of them what the tool saves them in hours per month, and what they would pay if it ' +
  'went away tomorrow. Then quote the next five prospects two different price points and see ' +
  'which one closes. Write down every objection; they tell you more than the yes answers do.';

const draft = (reply_text: string, mentions_product = false) => ({
  reply_text,
  mentions_product,
  rule_summary: 'No links and no product mention, as the subreddit asks.',
});
const fail = (reason: string) => ({ verdict: 'fail', reasons: [reason], confidence: 'high' });

describe('reddit_draft', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup();
  });
  afterEach(async () => w.drop());

  /** Runs a scan over one fit-5 thread, which leaves one reddit_draft ticket. */
  async function draftTicket(): Promise<string> {
    await addThread(w.deps, 'demo', 'https://www.reddit.com/r/SaaS/comments/abc/pricing/', THREAD);
    w.proxy.fake.enqueue({
      purpose: 'work',
      ticket_type: 'reddit_scan',
      content: { fit: 5, pain_category: 'pricing', pain_phrases: [] },
    });
    await w.ticket('growth', 'reddit_scan', { title: 'Reddit scan test' });
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });
    const t = [...w.deps.cp.tickets.values()].find((x) => x.title.startsWith('Draft reply '));
    if (!t) throw new Error('no draft ticket');
    return t.id;
  }
  const draftRequests = () =>
    w.proxy.fake.requests.filter((r) => r.ticket_type === 'reddit_draft' && r.purpose === 'work');

  it('a URL with allow_links false fails sub_rules and the next step is called', async () => {
    const id = await draftTicket();
    w.proxy.fake.enqueue(
      {
        purpose: 'work',
        ticket_type: 'reddit_draft',
        content: draft(`${HELP} More at https://example.com/pricing`),
      },
      { purpose: 'work', ticket_type: 'reddit_draft', content: draft(HELP) },
      { purpose: 'l1', content: pass() },
    );
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });
    const reqs = draftRequests();
    expect(reqs).toHaveLength(2);
    expect(reqs.map((r) => r.body.reasoning)).toEqual([{ effort: 'low' }, { effort: 'medium' }]);
    const prompt = (reqs[0].body.messages as { content: string }[])[0].content;
    expect(prompt).toContain(`<<<THREAD\n${THREAD}\nTHREAD>>>`);
    expect(prompt).toContain('Product mention allowed: no');

    const row = (
      await w.deps.db.query(
        `select d.status, d.mentions_product, d.tagged_url, d.artifact_id
           from reddit_drafts d`,
      )
    ).rows;
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ status: 'drafted', mentions_product: false, tagged_url: null });
    const l0 = (
      await w.deps.db.query(
        `select verdict from reviews where artifact_id = $1 and reviewer = 'l0:sub_rules'`,
        [row[0].artifact_id],
      )
    ).rows;
    expect(l0).toEqual([{ verdict: 'pass' }]);
    expect(w.deps.cp.statusOf(id)).toBe('awaiting_owner');
  });

  it('a haiku-5.5 author gets gpt-6-luna as its L1 reviewer', async () => {
    await draftTicket();
    w.proxy.fake.enqueue(
      { purpose: 'work', ticket_type: 'reddit_draft', content: draft(HELP) },
      { purpose: 'l1', content: pass() },
    );
    await runOnce(w.deps, { business: 'demo', agent: 'growth' });
    const l1 = (
      await w.deps.db.query(`select reviewer, reviewer_vendor from reviews where level = 'L1'`)
    ).rows;
    expect(l1).toEqual([{ reviewer: 'gpt-6-luna', reviewer_vendor: 'openai' }]);
    const art = (
      await w.deps.db.query('select author_model from artifacts where kind = $1', ['text'])
    ).rows;
    expect(art.map((a) => a.author_model)).toContain('haiku-5.5');
    // the rubric for reddit_draft reached the reviewer
    const l1req = w.proxy.fake.requests.find((r) => r.purpose === 'l1');
    expect((l1req!.body.messages as { content: string }[])[0].content).toContain(
      'It does not read as an advertisement.',
    );
  });

  it('L1 fails twice → run failed, ticket cancelled, no draft row, no escalation', async () => {
    const id = await draftTicket();
    w.proxy.fake.enqueue(
      { purpose: 'work', ticket_type: 'reddit_draft', content: draft(HELP) },
      { purpose: 'l1', content: fail('reads as an advertisement') },
      { purpose: 'work', ticket_type: 'reddit_draft', content: draft(HELP) },
      { purpose: 'l1', content: fail('still reads as an advertisement') },
    );
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'failed',
    });
    expect(w.deps.cp.statusOf(id)).toBe('cancelled');
    expect((await w.deps.db.query('select * from reddit_drafts')).rows).toHaveLength(0);
    expect(
      (await w.deps.db.query("select * from notifications where kind = 'escalation'")).rows,
    ).toHaveLength(0);
    // the second draft call carried the reviewer's reasons
    const second = draftRequests()[1];
    expect(JSON.stringify(second.body.messages)).toContain('reads as an advertisement');
    expect(second.body.reasoning).toEqual({ effort: 'medium' });
  });

  it('deepseek in the reddit_draft escalation fails the config check', () => {
    const dir = tempConfigDir();
    editYaml(dir, 'agents/growth/models.yaml', (v) => {
      v.reddit_draft.calls.draft.escalation.push({ model: 'deepseek-v4.1-flash', effort: 'low' });
      return v;
    });
    let err: unknown;
    try {
      checkConfig(new Config(dir));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).key).toBe('reddit_draft.calls.draft.escalation.3.model');
    expect((err as ConfigError).message).toContain('data_class reddit');
  });
});
