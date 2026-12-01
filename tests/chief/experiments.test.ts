import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  experimentComplete,
  experimentRestart,
  experimentStart,
  stopDecision,
} from '../../src/chief/experiments.js';
import { getBusiness } from '../../src/db/entities.js';
import { runJob } from '../../src/scheduler/runner.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

const rule = {
  metric: 'signups',
  op: '<',
  value: 5,
  min_sample: 3,
  sample: 'days',
  utm_campaign: 'c1',
};

describe('experiments and stop rules', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps({ now: '2026-12-01T12:00:00Z' });
  });
  afterEach(async () => d.testDb.drop());

  const signup = async (ref: string, campaign: string, at: string) => {
    const b = await getBusiness(d.db, 'demo');
    await d.db.query(
      `insert into demand_events (business_id, step, email_hash, utm_source, utm_campaign, occurred_at, external_ref)
       values ($1, 'signup', 'h', 'reddit', $2, $3, $4)`,
      [b.id, campaign, at, ref],
    );
  };
  const run = () => runJob({ ...d, dataDir: '/tmp' }, 'experiments:check');

  it('signups < 5 after 3 days with 2 signups stops, with one notification; restart needs a reason', async () => {
    const e = await experimentStart(d, {
      business: 'demo',
      hypothesis: 'Reddit replies bring signups',
      metric: 'signups',
      budgetUsd: '0',
      stopRule: JSON.stringify(rule),
    });
    await signup('a', 'c1', '2026-12-02T10:00:00Z');
    await signup('b', 'c1', '2026-12-03T10:00:00Z');
    await signup('c', 'other', '2026-12-03T10:00:00Z');
    await signup('d', 'c1', '2026-11-30T10:00:00Z'); // before the start

    d.setNow('2026-12-03T12:00:00Z'); // 2 days: sample too small
    await run();
    expect((await d.db.query('select status from experiments')).rows[0].status).toBe('running');

    d.setNow('2026-12-05T12:00:00Z'); // 4 days
    await run();
    await run();
    const row = (await d.db.query('select * from experiments where id = $1', [e.id])).rows[0];
    expect(row.status).toBe('stopped');
    expect(row.ended_at).not.toBeNull();
    expect(row.result).toContain('signups 2 < 5 with days 4');
    const n = (await d.db.query("select body from notifications where kind = 'experiment_stopped'"))
      .rows;
    expect(n).toHaveLength(1);

    await expect(experimentRestart(d, e.id, undefined)).rejects.toMatchObject({
      code: 'reason_required',
    });
    await expect(experimentRestart(d, e.id, '  ')).rejects.toMatchObject({
      code: 'reason_required',
    });
    const again = await experimentRestart(d, e.id.slice(0, 8), 'New subreddit list');
    expect(again).toMatchObject({ status: 'running', restart_reason: 'New subreddit list' });
    await expect(experimentRestart(d, again.id, 'x')).rejects.toMatchObject({
      code: 'not_stopped',
    });
    expect(await experimentComplete(d, again.id, 'Worked')).toMatchObject({
      status: 'completed',
    });
  });

  it('rejects a bad stop rule', async () => {
    await expect(
      experimentStart(d, {
        business: 'demo',
        hypothesis: 'h',
        metric: 'm',
        budgetUsd: 1,
        stopRule: JSON.stringify({ ...rule, metric: 'vibes' }),
      }),
    ).rejects.toMatchObject({ code: 'bad_stop_rule' });
  });

  it('a metric with a zero divisor is not evaluated; a spent budget stops', () => {
    const n = {
      signups: 0,
      spend_musd: 0,
      impressions: 0,
      clicks: 0,
      days: 10,
      ctr: null,
      cost_per_signup_musd: null,
    };
    const r = {
      ...rule,
      metric: 'ctr' as const,
      op: '<' as const,
      value: 0.5,
      sample: 'days' as const,
    };
    expect(stopDecision(r, 5_000_000, n).stop).toBe(false);
    expect(stopDecision(r, 5_000_000, { ...n, spend_musd: 5_000_000 })).toMatchObject({
      stop: true,
    });
  });
});
