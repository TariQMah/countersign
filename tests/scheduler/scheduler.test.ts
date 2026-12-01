import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Dispatcher } from '../../src/harness/dispatcher.js';
import { registerJob } from '../../src/scheduler/jobs.js';
import { runJob } from '../../src/scheduler/runner.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import {
  diffArtifact,
  markRead,
  mergeReq,
  openPr,
  passReviews,
  prTicket,
  publisherDeps,
} from '../helpers/publisher.js';
import { publish } from '../../src/publisher/publish.js';

describe('scheduler', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps();
  });
  afterEach(async () => d.testDb.drop());

  const sd = () => ({ ...d, dataDir: '/tmp' });

  it('records each execution in job_runs', async () => {
    registerJob('test:ok', { schedule: '* * * * *', run: async () => ({ n: 1 }) });
    expect(await runJob(sd(), 'test:ok')).toEqual({ job: 'test:ok', ok: true, detail: '{"n":1}' });
    const r = (await d.db.query("select ok, detail, ended_at from job_runs where job = 'test:ok'"))
      .rows[0];
    expect(r.ok).toBe(true);
    expect(r.ended_at).not.toBeNull();
  });

  it('a job that throws, run twice on one day: two failed job_runs and one notification', async () => {
    registerJob('test:boom', {
      schedule: '* * * * *',
      run: async () => {
        throw new Error('boom');
      },
    });
    await runJob(sd(), 'test:boom');
    await runJob(sd(), 'test:boom');
    expect((await d.db.query("select ok from job_runs where job = 'test:boom'")).rows).toEqual([
      { ok: false },
      { ok: false },
    ]);
    const n = (await d.db.query("select dedupe_key from notifications where kind = 'job_failed'"))
      .rows;
    expect(n).toEqual([{ dedupe_key: 'job_failed:test:boom:2026-12-01' }]);
  });

  it('never overlaps with itself', async () => {
    let release!: () => void;
    registerJob('test:slow', {
      schedule: '* * * * *',
      run: () => new Promise<void>((r) => (release = r)),
    });
    const first = runJob(sd(), 'test:slow');
    await new Promise((r) => setTimeout(r, 50));
    expect(await runJob(sd(), 'test:slow')).toMatchObject({ skipped: true });
    release();
    await first;
  });

  it('an approval 8 days old expires and its publish request is refused with expired', async () => {
    const p = publisherDeps(d);
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t);
    await passReviews(d, a);
    await markRead(d, t);
    const pr = await openPr(p, ['db/migrations/0002.sql']);
    const res = await publish(p, mergeReq(t, a.id, pr, a.sha256));
    await d.db.query("update approvals set created_at = now() - interval '8 days'");
    d.setNow(new Date());
    await runJob(sd(), 'approvals:expire');
    expect(
      (await d.db.query('select status from approvals where id = $1', [res.approval_id])).rows[0]
        .status,
    ).toBe('expired');
    expect((await d.db.query('select status, reason from publish_actions')).rows[0]).toEqual({
      status: 'refused',
      reason: 'expired',
    });
  });

  it('a run left running for 31 minutes is resumed; after two recoveries it fails and escalates', async () => {
    const t = await prTicket(d);
    const agent = (await d.db.query("select id from agents where slug = 'engineer'")).rows[0].id;
    const run = (
      await d.db.query(
        "insert into runs (ticket_id, agent_id, status, updated_at) values ($1, $2, 'running', $3) returning id",
        [t, agent, new Date('2026-12-01T11:29:00Z')],
      )
    ).rows[0].id;
    const resumes: string[] = [];
    const disp = new Dispatcher(d, undefined, (id) => {
      resumes.push(id);
      return { exited: Promise.resolve(0) };
    });
    for (let i = 0; i < 2; i++) {
      await runJob(sd(), 'runs:recover');
      const cp = (await d.db.query('select checkpoint from runs where id = $1', [run])).rows[0]
        .checkpoint;
      expect(cp).toMatchObject({ recoveries: i + 1, resume_requested: true });
      expect(await disp.tick()).toContain('demo/engineer:resume');
      await disp.drain();
      // the resumed run stalls again
      await d.db.query(
        'update runs set updated_at = $2, checkpoint = checkpoint || \'{"resume_requested": false}\' where id = $1',
        [run, new Date(d.clock().getTime() - 31 * 60_000)],
      );
    }
    expect(resumes).toEqual([run, run]);
    await runJob(sd(), 'runs:recover');
    expect((await d.db.query('select status from runs where id = $1', [run])).rows[0].status).toBe(
      'failed',
    );
    expect(
      (await d.db.query('select status from ticket_meta where ticket_id = $1', [t])).rows[0].status,
    ).toBe('awaiting_owner');
    expect((await d.cp.listComments(t)).some((c) => c.body.startsWith('ESCALATION:'))).toBe(true);
  });
});
