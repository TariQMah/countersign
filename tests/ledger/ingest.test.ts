import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Config } from '../../src/config/loader.js';
import { demandRecord, hashEmail } from '../../src/ledger/ingest.js';
import { runJob } from '../../src/scheduler/runner.js';
import { FakeD1 } from '../../src/testing/fake-d1.js';
import { editYaml, makeDeps, tempConfigDir, type TestDeps } from '../helpers/deps.js';

describe('demand ingest', () => {
  let d: TestDeps;
  let d1: FakeD1;
  beforeEach(async () => {
    const dir = tempConfigDir();
    editYaml(dir, 'businesses/demo/business.yaml', (v) => ({ ...v, d1_database_id: 'db-demo' }));
    d = await makeDeps({ configDir: dir });
    d.config = new Config(dir);
    d1 = await new FakeD1().start();
  });
  afterEach(async () => {
    await d1.stop();
    await d.testDb.drop();
  });

  const sd = () => ({
    ...d,
    dataDir: '/tmp',
    cloudflare: { token: 't', accountId: 'acct', apiUrl: d1.apiUrl },
  });

  it('3 signups and 5 page views, run twice: 3 demand_events and a count of 5', async () => {
    for (let i = 0; i < 3; i++)
      d1.addEvent('db-demo', {
        name: 'signup',
        email_hash: hashEmail(`u${i}@example.com`),
        utm_source: 'reddit',
        utm_campaign: 'c1',
      });
    for (let i = 0; i < 5; i++)
      d1.addEvent('db-demo', { name: 'page_view', utm_source: 'reddit', utm_campaign: 'c1' });
    expect((await runJob(sd(), 'ingest:d1')).ok).toBe(true);
    expect((await runJob(sd(), 'ingest:d1')).ok).toBe(true);
    const demand = (
      await d.db.query(
        'select step, utm_source, external_ref from demand_events order by external_ref',
      )
    ).rows;
    expect(demand).toEqual([
      { step: 'signup', utm_source: 'reddit', external_ref: 'd1:demo:1' },
      { step: 'signup', utm_source: 'reddit', external_ref: 'd1:demo:2' },
      { step: 'signup', utm_source: 'reddit', external_ref: 'd1:demo:3' },
    ]);
    expect(
      (await d.db.query("select day::text, count from web_events_daily where name = 'page_view'"))
        .rows,
    ).toEqual([{ day: '2026-12-01', count: 5 }]);
    // The second run started from the stored cursor.
    expect(d1.queries.at(-1)?.params).toEqual([8]);
    const detail = (
      await d.db.query(
        "select detail from job_runs where job = 'ingest:d1' order by started_at desc limit 1",
      )
    ).rows[0].detail;
    expect(JSON.parse(detail)).toEqual({ cursors: { demo: 8 } });
  });

  it('pricing answers become demand events; unsubscribes and deposit clicks are counted', async () => {
    d1.addEvent('db-demo', {
      name: 'pricing_answer',
      email_hash: hashEmail('a@example.com'),
      value: '$25',
    });
    d1.addEvent('db-demo', { name: 'deposit_click' });
    d1.addEvent('db-demo', { name: 'unsubscribe', email_hash: hashEmail('a@example.com') });
    await runJob(sd(), 'ingest:d1');
    expect((await d.db.query('select step from demand_events')).rows).toEqual([
      { step: 'pricing_answer' },
    ]);
    expect(
      (await d.db.query('select name, count from web_events_daily order by name')).rows,
    ).toEqual([
      { name: 'deposit_click', count: 1 },
      { name: 'unsubscribe', count: 1 },
    ]);
  });

  it('countersign demand record hashes the address and never stores it', async () => {
    const r = await demandRecord(d, {
      business: 'demo',
      step: 'deposit',
      email: ' Jane@Example.com ',
      amountUsd: '49.5',
      ref: 'stripe-1',
    });
    expect(r.external_ref).toBe('manual:stripe-1');
    const row = (await d.db.query('select * from demand_events')).rows[0];
    expect(row).toMatchObject({
      step: 'deposit',
      email_hash: hashEmail('jane@example.com'),
      amount_musd: 49_500_000,
    });
    expect(JSON.stringify(row)).not.toContain('Jane');
    await expect(
      demandRecord(d, {
        business: 'demo',
        step: 'deposit',
        email: 'x@example.com',
        ref: 'stripe-1',
      }),
    ).rejects.toMatchObject({ code: 'duplicate_ref' });
  });
});
