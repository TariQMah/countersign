import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { wordOverlap } from '../../src/chief/instruction.js';
import { assumptionAdd } from '../../src/chief/assumptions.js';
import { runOnce } from '../../src/harness/run.js';
import { handleCommand } from '../../src/notifier/commands.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const classification = (over: Record<string, unknown> = {}) => ({
  title: 'Add a dark mode toggle',
  impact: 'Users can switch the app to dark mode',
  cost_usd: 0,
  recurring: false,
  reversible: true,
  visibility: 'internal',
  action_types: [],
  measure: 'Toggle ships behind a flag',
  undo: 'Remove the flag',
  stop_rule: 'Stop if error rate rises',
  ticket_type: 'pull_request',
  repo: 'product',
  claims: [],
  ...over,
});
const premortem = {
  failure_modes: [
    { what: 'nobody uses it', likelihood: 'medium' },
    { what: 'it breaks the layout', likelihood: 'low' },
    { what: 'it slows releases', likelihood: 'low' },
  ],
  kill_criteria: ['fewer than 10 users in a month'],
};
const objection = (over: Record<string, unknown> = {}) => ({
  object: true,
  objection: 'Measured: signups come from Reddit, not from the app.',
  evidence_refs: ['measured'],
  prediction: 'No change in signups.',
  alternative: 'Spend the week on the Reddit funnel.',
  ...over,
});

describe('owner instructions', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup();
  });
  afterEach(async () => w.drop());

  const work = (content: object) => ({
    purpose: 'work',
    ticket_type: 'owner_instruction',
    content,
  });
  const run = () => runOnce(w.deps, { business: 'demo', agent: 'chief' });
  const instructionTicket = () =>
    [...w.deps.cp.tickets.values()].find((t) => t.title.startsWith('Owner instruction'))!;
  const engineerTickets = () =>
    [...w.deps.cp.tickets.values()].filter((t) => t.agent === 'engineer');
  const proposal = async () => (await w.deps.db.query('select * from proposals')).rows[0];
  const notes = async (kind: string) =>
    (await w.deps.db.query('select body from notifications where kind = $1', [kind])).rows;

  it('a tier-0 instruction is approved with no object call and no pre-mortem', async () => {
    expect(await handleCommand(w.deps, '/do demo Add a dark mode toggle')).toBe(
      'instruction received',
    );
    expect(instructionTicket().body).toMatch(
      /---\n\nAdd a dark mode toggle$|---\nAdd a dark mode toggle$/,
    );
    w.proxy.fake.enqueue(work(classification()));
    expect(await run()).toMatchObject({ status: 'succeeded' });
    expect(await proposal()).toMatchObject({
      status: 'approved',
      tier: 0,
      from_owner: true,
      actor: 'owner',
    });
    expect(w.proxy.fake.requests.map((r) => r.purpose)).toEqual(['work']);
    expect(engineerTickets()).toHaveLength(1);
    expect(engineerTickets()[0].title).toBe('Add a dark mode toggle');
    expect(w.deps.cp.statusOf(instructionTicket().id)).toBe('done');
    const ok = await notes('proposal');
    expect(ok[0].body).toMatch(/^OK [0-9a-f]{8}: Add a dark mode toggle \(tier 0\)$/);
  });

  it('an objection with evidence, then /proceed with a prediction', async () => {
    await assumptionAdd(w.deps, {
      business: 'demo',
      claim: 'Signups come from Reddit threads',
      status: 'measured',
      evidence: 'demand 2026-W48',
    });
    await handleCommand(w.deps, '/do demo Build a mobile app for the owner');
    w.proxy.fake.enqueue(
      work(classification({ title: 'Build a mobile app', visibility: 'public', cost_usd: 10 })),
      { purpose: 'premortem', content: premortem },
      work(objection()),
    );
    expect(await run()).toMatchObject({ status: 'succeeded' });
    const p = await proposal();
    expect(p).toMatchObject({ status: 'open', tier: 1 });
    expect(p.review_artifact_id).not.toBeNull();
    const d = (await w.deps.db.query('select * from owner_decisions')).rows[0];
    expect(d).toMatchObject({
      objection: 'Measured: signups come from Reddit, not from the app.',
      evidence_refs: ['measured'],
      chief_prediction: 'No change in signups.',
      owner_choice: null,
    });
    expect(w.deps.cp.statusOf(instructionTicket().id)).toBe('awaiting_owner');
    const obj = await notes('objection');
    expect(obj).toHaveLength(1);
    expect(obj[0].body).toContain(`OBJECTION ${p.id.slice(0, 8)}`);
    expect(obj[0].body).toContain(`/proceed ${p.id.slice(0, 8)}`);
    expect(engineerTickets()).toHaveLength(0);
    // the measured assumption reached the objection call
    const objReq = w.proxy.fake.requests[2];
    expect(JSON.stringify(objReq.body.messages)).toContain(
      'Signups come from Reddit threads (evidence: demand 2026-W48)',
    );
    const calls = w.proxy.fake.requests.length;
    expect(await handleCommand(w.deps, `/proceed ${p.id.slice(0, 8)} it will work`)).toBe(
      `proceeding with ${p.id.slice(0, 8)}`,
    );
    expect(await proposal()).toMatchObject({ status: 'approved' });
    expect((await w.deps.db.query('select * from owner_decisions')).rows[0]).toMatchObject({
      owner_choice: 'proceed',
      owner_prediction: 'it will work',
    });
    expect(engineerTickets().map((t) => t.title)).toEqual(['Build a mobile app']);
    expect(w.deps.cp.statusOf(instructionTicket().id)).toBe('done');
    expect(w.proxy.fake.requests).toHaveLength(calls);
    // no second objection: the reply is refused
    expect(await handleCommand(w.deps, `/drop ${p.id.slice(0, 8)}`)).toMatch(/^error not_pending/);
  });

  it('an objection whose evidence_refs holds only an unknown key is no objection', async () => {
    await handleCommand(w.deps, '/do demo Post on the blog');
    w.proxy.fake.enqueue(
      work(
        classification({
          title: 'Blog post',
          visibility: 'public',
          ticket_type: 'none',
          repo: null,
        }),
      ),
      { purpose: 'premortem', content: premortem },
      work(objection({ evidence_refs: ['vibes'] })),
    );
    expect(await run()).toMatchObject({ status: 'succeeded' });
    expect(await proposal()).toMatchObject({ status: 'approved', tier: 1 });
    expect((await w.deps.db.query('select objection from owner_decisions')).rows[0]).toEqual({
      objection: null,
    });
    expect(await notes('objection')).toHaveLength(0);
    // ticket_type none: a comment, and the instruction is done
    const c = w.deps.cp.comments.filter((x) => x.ticketId === instructionTicket().id);
    expect(
      c.some((x) =>
        x.raw.includes(
          'No ticket type covers this instruction. Use the matching command or create a ticket.',
        ),
      ),
    ).toBe(true);
    expect(w.deps.cp.statusOf(instructionTicket().id)).toBe('done');
  });

  it('an unmatched claim becomes an owner belief; the pre-mortem names nobody', async () => {
    await assumptionAdd(w.deps, {
      business: 'demo',
      claim: 'Teams of five buy the annual plan',
      status: 'guess',
    });
    await handleCommand(w.deps, '/do demo The owner wants the engineer to build a mobile app');
    w.proxy.fake.enqueue(
      work(
        classification({
          title: 'The owner wants a mobile app from engineer',
          impact: 'growth and chief expect more signups for the owner',
          visibility: 'public',
          claims: ['Customers want a mobile app', 'Teams of five buy the annual plan'],
        }),
      ),
      { purpose: 'premortem', content: premortem },
      work(objection({ object: false, evidence_refs: [] })),
    );
    expect(await run()).toMatchObject({ status: 'succeeded' });
    const beliefs = (
      await w.deps.db.query(`select claim from assumptions where status = 'owner_belief'`)
    ).rows;
    expect(beliefs).toEqual([{ claim: 'Customers want a mobile app' }]);
    const objReq = JSON.stringify(w.proxy.fake.requests[2].body.messages);
    expect(objReq).toContain('[UNVERIFIED owner belief] Customers want a mobile app');
    expect(objReq).toContain('[GUESS] Teams of five buy the annual plan');

    const pm = w.proxy.fake.requests.find((r) => r.purpose === 'premortem')!;
    const body = JSON.stringify(pm.body).toLowerCase();
    for (const name of ['owner', 'engineer', 'growth', 'chief']) expect(body).not.toContain(name);
  });

  it('/change and /drop', async () => {
    const objecting = async (text: string) => {
      await handleCommand(w.deps, `/do demo ${text}`);
      w.proxy.fake.enqueue(
        work(classification({ title: text, visibility: 'public' })),
        { purpose: 'premortem', content: premortem },
        work(objection({ evidence_refs: ['pnl'] })),
      );
      await run();
      return (await w.deps.db.query('select id, ticket_id from proposals where title = $1', [text]))
        .rows[0];
    };
    const a = await objecting('First idea');
    expect(await handleCommand(w.deps, `/change ${a.id.slice(0, 8)} A better idea`)).toMatch(
      /^changed/,
    );
    expect(w.deps.cp.statusOf(a.ticket_id)).toBe('cancelled');
    expect(
      [...w.deps.cp.tickets.values()].filter((t) => t.body.endsWith('A better idea')),
    ).toHaveLength(1);
    const b = await objecting('Second idea');
    expect(await handleCommand(w.deps, `/drop ${b.id}`)).toBe(`dropped ${b.id.slice(0, 8)}`);
    const rows = (
      await w.deps.db.query(
        `select p.status, d.owner_choice from proposals p join owner_decisions d on d.proposal_id = p.id
          where p.id = any($1::uuid[]) order by p.created_at`,
        [[a.id, b.id]],
      )
    ).rows;
    expect(rows).toEqual([
      { status: 'rejected', owner_choice: 'change' },
      { status: 'rejected', owner_choice: 'drop' },
    ]);
  });

  it('word overlap', () => {
    expect(wordOverlap('Customers want a mobile app', 'customers want a mobile app!')).toBe(1);
    expect(wordOverlap('a b', 'b c')).toBeCloseTo(1 / 3);
  });
});
