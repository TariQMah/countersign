import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runOnce } from '../../src/harness/run.js';
import { runJob } from '../../src/scheduler/runner.js';
import { prTicket } from '../helpers/publisher.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

describe('step-ins', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup();
  });
  afterEach(async () => w.drop());

  const stepins = async () => (await w.deps.db.query('select * from stepins')).rows;
  const decide = (content: object) => ({ purpose: 'work', ticket_type: 'stepin', content });

  it('bounce_count 3 and a rewrite: one stepins row however often the job runs, the target cancelled, a new ticket', async () => {
    const target = await prTicket(w.deps);
    await w.deps.db.query('update ticket_meta set bounce_count = 3 where ticket_id = $1', [target]);
    await w.deps.cp.addComment(target, 'engineer', 'Tests keep failing on CI only');
    for (let i = 0; i < 3; i++) await runJob(w.deps, 'chief:stepins');
    expect(await stepins()).toHaveLength(1);
    const stepinTickets = [...w.deps.cp.tickets.values()].filter((t) => t.agent === 'chief');
    expect(stepinTickets).toHaveLength(1);
    expect(stepinTickets[0].body).toContain(`"stepin_id":"${(await stepins())[0].id}"`);

    w.proxy.fake.enqueue(
      decide({
        action: 'rewrite',
        new_title: 'Add HELLO.md, tests only',
        new_dod: 'HELLO.md exists and the test suite passes',
        note: 'Split the flaky part out',
      }),
    );
    expect(await runOnce(w.deps, { business: 'demo', agent: 'chief' })).toMatchObject({
      status: 'succeeded',
    });
    const prompt = JSON.stringify(w.proxy.fake.requests[0].body.messages);
    expect(prompt).toContain('bounced 3 times');
    expect(prompt).toContain('Tests keep failing on CI only');
    expect(w.deps.cp.statusOf(target)).toBe('cancelled');
    const fresh = [...w.deps.cp.tickets.values()].filter(
      (t) => t.title === 'Add HELLO.md, tests only',
    );
    expect(fresh).toHaveLength(1);
    expect(fresh[0].agent).toBe('engineer');
    expect(fresh[0].body).toContain('type: pull_request');
    expect(fresh[0].body).toContain('repo: product');
    expect(fresh[0].body).toContain('dod: HELLO.md exists and the test suite passes');
    const s = (await stepins())[0];
    expect(s.handled_at).not.toBeNull();
    expect(s.decision).toMatchObject({ action: 'rewrite', created_ticket: fresh[0].id });
    await runJob(w.deps, 'chief:stepins');
    expect(await stepins()).toHaveLength(1);
  });

  it('two failed runs and a stuck ticket; escalate and cancel', async () => {
    const a = await prTicket(w.deps);
    const b = await prTicket(w.deps);
    const meta = (await w.deps.db.query('select * from ticket_meta where ticket_id = $1', [a]))
      .rows[0];
    for (let i = 0; i < 2; i++)
      await w.deps.db.query(
        `insert into runs (ticket_id, agent_id, status) values ($1, $2, 'failed')`,
        [a, meta.agent_id],
      );
    await w.deps.db.query(
      `update ticket_meta set status = 'open', created_at = $2 where ticket_id = $1`,
      [b, new Date('2026-11-20T00:00:00Z')],
    );
    await runJob(w.deps, 'chief:stepins');
    expect((await stepins()).map((s) => s.dedupe_key).sort()).toEqual(
      [`failed:${a}`, `stuck:${b}`].sort(),
    );
    const keyOf = async (ticket: string) =>
      (await w.deps.db.query('select dedupe_key from stepins where ticket_id = $1', [ticket]))
        .rows[0].dedupe_key as string;
    // the stepin tickets run in the order they were created (by dedupe_key)
    const first = (await keyOf(a)) < (await keyOf(b)) ? 'a' : 'b';
    const acts = {
      a: decide({ action: 'escalate', new_title: '', new_dod: '', note: 'Needs a CI secret' }),
      b: decide({ action: 'cancel', new_title: '', new_dod: '', note: 'No longer needed' }),
    };
    w.proxy.fake.enqueue(first === 'a' ? acts.a : acts.b);
    await runOnce(w.deps, { business: 'demo', agent: 'chief' });
    w.proxy.fake.enqueue(first === 'a' ? acts.b : acts.a);
    await runOnce(w.deps, { business: 'demo', agent: 'chief' });
    expect(w.deps.cp.statusOf(a)).toBe('awaiting_owner');
    expect(w.deps.cp.statusOf(b)).toBe('cancelled');
    const esc = (await w.deps.db.query("select body from notifications where kind = 'escalation'"))
      .rows;
    expect(esc.some((n) => n.body.includes('Needs a CI secret'))).toBe(true);
  });
});
