import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decisionOutcome, proposalCreate, scoreboard } from '../../src/chief/proposals.js';
import { handleCommand } from '../../src/notifier/commands.js';
import { runJob } from '../../src/scheduler/runner.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const file = (over: Record<string, unknown> = {}) => ({
  title: 'Refresh the landing page copy',
  impact: 'Clearer copy may lift signups',
  cost_usd: 0,
  recurring: false,
  reversible: true,
  visibility: 'internal',
  action_types: [],
  measure: 'Signups per week',
  undo: 'Restore the old copy',
  stop_rule: 'Stop if signups fall for two weeks',
  ...over,
});
const premortem = {
  failure_modes: [
    { what: 'a', likelihood: 'low' },
    { what: 'b', likelihood: 'low' },
    { what: 'c', likelihood: 'medium' },
  ],
  kill_criteria: [],
};

describe('agent proposals and outcomes', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup();
  });
  afterEach(async () => w.drop());

  const create = (over: Record<string, unknown> = {}) =>
    proposalCreate(w.deps, { business: 'demo', actor: 'growth', proposal: file(over) });
  const row = async (id: string) =>
    (await w.deps.db.query('select * from proposals where id = $1', [id])).rows[0];

  it('tier 0 is approved at once, with no pre-mortem', async () => {
    const r = await create();
    expect(r).toMatchObject({ tier: 0, status: 'approved' });
    expect(await row(r.proposal_id)).toMatchObject({ from_owner: false, actor: 'growth' });
    expect(w.proxy.fake.requests).toHaveLength(0);
  });

  it('tier 1 runs a pre-mortem, saves the report, is approved and the owner is told', async () => {
    w.proxy.fake.enqueue({ purpose: 'premortem', content: premortem });
    const r = await create({ visibility: 'public' });
    expect(r).toMatchObject({ tier: 1, status: 'approved' });
    const p = await row(r.proposal_id);
    expect(p.review_artifact_id).not.toBeNull();
    const n = (await w.deps.db.query("select body from notifications where kind = 'proposal'"))
      .rows;
    expect(n[0].body).toContain(`APPROVED ${r.proposal_id.slice(0, 8)}`);
  });

  it('tier 2 waits for /approve or /deny', async () => {
    w.proxy.fake.enqueue(
      { purpose: 'premortem', content: premortem },
      { purpose: 'premortem', content: premortem },
    );
    const a = await create({ reversible: false });
    const b = await create({ recurring: true, cost_usd: 5 });
    expect([a.tier, b.tier]).toEqual([2, 2]);
    expect(await row(a.proposal_id)).toMatchObject({ status: 'open' });
    expect(await handleCommand(w.deps, `/approve ${a.approval_id!.slice(0, 8)}`)).toMatch(
      /^approved/,
    );
    expect(await handleCommand(w.deps, `/deny ${b.approval_id!.slice(0, 8)}`)).toMatch(/^denied/);
    expect((await row(a.proposal_id)).status).toBe('approved');
    expect((await row(b.proposal_id)).status).toBe('rejected');
    const approvals = (
      await w.deps.db.query('select status from approvals order by created_at, id')
    ).rows;
    expect(approvals.map((x) => x.status).sort()).toEqual(['approved', 'denied']);
  });

  it('rejects a file with an unknown field or a bad actor', async () => {
    await expect(
      proposalCreate(w.deps, {
        business: 'demo',
        actor: 'growth',
        proposal: { ...file(), repo: 'product' },
      }),
    ).rejects.toMatchObject({ code: 'bad_proposal' });
    await expect(
      proposalCreate(w.deps, { business: 'demo', actor: 'owner', proposal: file() }),
    ).rejects.toMatchObject({ code: 'bad_args' });
  });

  it('proposals:expire, decision outcome and the scoreboard', async () => {
    w.proxy.fake.enqueue({ purpose: 'premortem', content: premortem });
    const open = await create({ reversible: false });
    const a = await create();
    const b = await create({ title: 'Second' });
    w.deps.setNow('2026-12-09T12:00:00Z'); // 8 days later
    await runJob(w.deps, 'proposals:expire');
    await runJob(w.deps, 'proposals:expire');
    expect((await row(open.proposal_id)).status).toBe('expired');
    expect(
      (await w.deps.db.query("select body from notifications where body like 'EXPIRED %'")).rows,
    ).toHaveLength(1);

    await decisionOutcome(w.deps, a.proposal_id.slice(0, 8), { right: 'chief', note: 'worked' });
    await expect(
      decisionOutcome(w.deps, b.proposal_id, { right: 'nobody', note: 'x' }),
    ).rejects.toMatchObject({ code: 'bad_args' });
    expect(await scoreboard(w.deps, 'demo')).toEqual({
      business: 'demo',
      chief: 1,
      owner: 0,
      neither: 0,
      no_outcome_yet: 1,
    });
  });
});
