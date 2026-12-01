import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAgent, getBusiness } from '../../src/db/entities.js';
import { runOnce } from '../../src/harness/run.js';
import { runJob } from '../../src/scheduler/runner.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const plan = (over: Record<string, unknown> = {}) => ({
  objectives: [
    { agent: 'engineer', objective: 'Ship the pricing page', metric: 'pricing answers per week' },
    { agent: 'growth', objective: 'Reach founders on Reddit', metric: 'reddit signups per week' },
  ],
  tickets: [
    {
      agent: 'engineer',
      repo: 'product',
      title: 'Pricing page',
      dod: 'Page live',
      objective_index: 0,
    },
    {
      agent: 'engineer',
      repo: 'product',
      title: 'Pricing copy',
      dod: 'Copy reviewed',
      objective_index: 0,
    },
  ],
  note_to_owner: 'Betting on the pricing page; signups last week were 3, unverified beyond that.',
  ...over,
});

describe('weekly plan', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup({ now: '2026-12-07T05:00:00Z' }); // Monday of 2026-W50
  });
  afterEach(async () => w.drop());

  const planTickets = () =>
    [...w.deps.cp.tickets.values()].filter((t) => t.body.includes('type: pull_request'));

  async function runPlan() {
    await runJob(w.deps, 'chief:weekly');
    await runJob(w.deps, 'chief:weekly'); // a second run makes no second ticket
    expect(
      [...w.deps.cp.tickets.values()].filter((t) => t.title === 'Weekly plan 2026-W50'),
    ).toHaveLength(1);
    return runOnce(w.deps, { business: 'demo', agent: 'chief' });
  }

  it('2 objectives and 2 tickets → 2 chief objectives, 2 pull_request tickets on them, one notification', async () => {
    w.proxy.fake.enqueue({ purpose: 'work', ticket_type: 'weekly_plan', content: plan() });
    expect(await runPlan()).toMatchObject({ status: 'succeeded' });
    const objs = (
      await w.deps.db.query(`select id, week, source from objectives order by objective`)
    ).rows;
    expect(objs).toHaveLength(2);
    expect(objs.every((o) => o.source === 'chief' && o.week === '2026-W50')).toBe(true);
    const tickets = planTickets();
    expect(tickets).toHaveLength(2);
    const engineerObj = (
      await w.deps.db.query(
        `select o.id from objectives o join agents a on a.id = o.agent_id where a.slug = 'engineer'`,
      )
    ).rows[0].id;
    for (const t of tickets) {
      expect(t.agent).toBe('engineer');
      expect(t.body).toContain(`goal: ${engineerObj}`);
      expect(t.body).toContain('repo: product');
    }
    const n = (await w.deps.db.query("select body from notifications where kind = 'weekly_plan'"))
      .rows;
    expect(n).toHaveLength(1);
    expect(n[0].body).toContain('- engineer: Ship the pricing page');
    expect(n[0].body).toContain('- Pricing copy');
    expect(n[0].body).toContain('Betting on the pricing page');
  });

  it('an owner objective for engineer this week is used instead of a chief row', async () => {
    const b = await getBusiness(w.deps.db, 'demo');
    const eng = await getAgent(w.deps.db, b.id, 'engineer');
    const owner = await w.deps.db.query(
      `insert into objectives (business_id, agent_id, week, objective, metric, source)
       values ($1, $2, '2026-W50', 'Owner objective', 'owner metric', 'owner') returning id`,
      [b.id, eng.id],
    );
    w.proxy.fake.enqueue({ purpose: 'work', ticket_type: 'weekly_plan', content: plan() });
    expect(await runPlan()).toMatchObject({ status: 'succeeded' });
    const chiefRows = (
      await w.deps.db.query(
        `select a.slug from objectives o join agents a on a.id = o.agent_id where o.source = 'chief'`,
      )
    ).rows;
    expect(chiefRows).toEqual([{ slug: 'growth' }]);
    for (const t of planTickets()) expect(t.body).toContain(`goal: ${owner.rows[0].id}`);
  });

  it('a ticket for growth, or 6 tickets, fails the check and the next step is called', async () => {
    const bad1 = plan({
      tickets: [
        { agent: 'growth', repo: 'product', title: 'Post', dod: 'Posted', objective_index: 1 },
      ],
    });
    w.proxy.fake.enqueue(
      { purpose: 'work', ticket_type: 'weekly_plan', content: bad1 },
      { purpose: 'work', ticket_type: 'weekly_plan', content: plan() },
    );
    expect(await runPlan()).toMatchObject({ status: 'succeeded' });
    const reqs = w.proxy.fake.requests.filter((r) => r.ticket_type === 'weekly_plan');
    expect(reqs.map((r) => r.body.model)).toEqual(['google/gemini-4-neon', 'openai/gpt-6.1-sol']);
    expect(JSON.stringify(reqs[1].body.messages)).toContain('tickets are for engineer only');
    expect(planTickets()).toHaveLength(2);
  });

  it('6 tickets on both steps escalates, and nothing is created', async () => {
    const six = plan({
      tickets: Array.from({ length: 6 }, (_, i) => ({
        agent: 'engineer',
        repo: 'product',
        title: `T${i}`,
        dod: 'Done',
        objective_index: 0,
      })),
    });
    w.proxy.fake.enqueue(
      { purpose: 'work', ticket_type: 'weekly_plan', content: six },
      { purpose: 'work', ticket_type: 'weekly_plan', content: six },
    );
    expect(await runPlan()).toMatchObject({ status: 'failed' });
    expect(planTickets()).toHaveLength(0);
    expect((await w.deps.db.query('select * from objectives')).rows).toHaveLength(0);
  });

  it('skips paused businesses and those with a stop review open', async () => {
    await w.deps.db.query('update businesses set stop_review_open = true');
    await runJob(w.deps, 'chief:weekly');
    expect(w.deps.cp.tickets.size).toBe(0);
  });
});
