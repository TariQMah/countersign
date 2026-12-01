import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getBusiness } from '../../src/db/entities.js';
import { runOnce } from '../../src/harness/run.js';
import { handleCommand } from '../../src/notifier/commands.js';
import { runJob } from '../../src/scheduler/runner.js';
import { prTicket } from '../helpers/publisher.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

describe('check-in', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    w = await workflowSetup({ now: '2026-12-02T08:00:00Z' });
  });
  afterEach(async () => w.drop());

  const checkins = () =>
    [...w.deps.cp.tickets.values()].filter((t) => t.title.startsWith('Check-in '));

  it('one checkin ticket per local day after digest_time; the notification holds the summary and the numbers', async () => {
    const d = w.deps;
    const b = await getBusiness(d.db, 'demo');
    // yesterday: one engineer ticket done, one signup; now: one pending approval, one waiting ticket
    const t = await prTicket(d);
    await d.db.query(
      `update ticket_meta set status = 'done', updated_at = $2 where ticket_id = $1`,
      [t, '2026-12-01T15:00:00Z'],
    );
    const t2 = await prTicket(d);
    await d.db.query(`update ticket_meta set status = 'awaiting_owner' where ticket_id = $1`, [t2]);
    await d.db.query(
      `insert into demand_events (business_id, step, email_hash, occurred_at, external_ref)
       values ($1, 'signup', 'h', '2026-12-01T10:00:00Z', 'x1'), ($1, 'signup', 'h', '2026-12-02T01:00:00Z', 'x2')`,
      [b.id],
    );
    await d.db.query(
      `insert into approvals (business_id, subject_kind, subject_id, summary, status)
       values ($1, 'proposal', gen_random_uuid(), 's', 'pending')`,
      [b.id],
    );

    await runJob(d, 'chief:checkin'); // 08:00, before digest_time 09:00
    expect(checkins()).toHaveLength(0);
    d.setNow('2026-12-02T09:00:00Z');
    await runJob(d, 'chief:checkin');
    await runJob(d, 'chief:checkin');
    expect(checkins()).toHaveLength(1);

    w.proxy.fake.enqueue({
      purpose: 'work',
      ticket_type: 'checkin',
      content: { summary: 'Quiet day: one ticket done, one signup. One approval waits for you.' },
    });
    expect(await runOnce(d, { business: 'demo', agent: 'chief' })).toMatchObject({
      status: 'succeeded',
    });
    const prompt = JSON.stringify(w.proxy.fake.requests[0].body.messages);
    expect(prompt).toContain('Day: 2026-12-01');
    const n = (await d.db.query("select body from notifications where kind = 'checkin'")).rows;
    expect(n).toHaveLength(1);
    expect(n[0].body).toContain('Quiet day');
    expect(n[0].body).toContain('Tickets done: chief 0, engineer 1, growth 0');
    expect(n[0].body).toContain('Signups: 1');
    expect(n[0].body).toContain('Pending approvals: 1');
    expect(n[0].body).toContain('Tickets waiting for you: 1');

    // the ticket ran today, so the job makes no second one
    await runJob(d, 'chief:checkin');
    expect(checkins()).toHaveLength(1);
    // /report makes one immediately
    expect(await handleCommand(d, '/report demo')).toBe('check-in for demo on its way');
    expect(checkins()).toHaveLength(2);
  });
});
