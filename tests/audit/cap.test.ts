import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cappedSpend, deferIfCapped, registerDeferrable } from '../../src/audit/cap.js';
import { getBusiness } from '../../src/db/entities.js';
import { runJob } from '../../src/scheduler/runner.js';
import { editYaml, makeDeps, tempConfigDir, type TestDeps } from '../helpers/deps.js';
import { openCeilings, req, startProxy, type ProxyHarness } from '../helpers/llm.js';

describe('cap and deferred jobs', () => {
  let d: TestDeps;
  let p: ProxyHarness;
  beforeEach(async () => {
    const dir = tempConfigDir();
    editYaml(dir, 'businesses/demo/business.yaml', (v) => ({
      ...v,
      audit_tuning_monthly_cap_musd: 1,
    }));
    d = await makeDeps({ configDir: dir });
    p = await startProxy(d);
    await openCeilings(d);
  });
  const call = async (body: ReturnType<typeof req>) => {
    const r = await p.app.inject({ method: 'POST', url: '/v1/complete', payload: body });
    return { status: r.statusCode, body: r.json() };
  };
  afterEach(async () => {
    await p.stop();
    await d.testDb.drop();
  });

  it('a replay call when capped spend equals the cap gets 402 audit_cap_reached; nothing is paused; work succeeds', async () => {
    const first = await call(req({ purpose: 'replay', actor: 'auditor' }));
    expect(first.status).toBe(200);
    const b = await getBusiness(d.db, 'demo');
    expect(await cappedSpend(d.db, b.id, d.clock())).toBeGreaterThanOrEqual(1);
    const capped = await call(req({ purpose: 'replay', actor: 'auditor' }));
    expect(capped.status).toBe(402);
    expect(capped.body).toMatchObject({ error: 'audit_cap_reached' });
    const paused = (
      await d.db.query(
        `select (select count(*)::int from businesses where paused) + (select count(*)::int from teams where paused)
              + (select count(*)::int from agents where paused) as n`,
      )
    ).rows[0].n;
    expect(paused).toBe(0);
    const work = await call(req({ purpose: 'work' }));
    expect(work.status).toBe(200);
  });

  it('deferIfCapped inserts a row for the first day of next month; deferred:run starts it then', async () => {
    await call(req({ purpose: 'audit', actor: 'auditor' }));
    const ran: unknown[] = [];
    registerDeferrable('test:job', async (_deps, args) => {
      ran.push(args);
    });
    expect(await deferIfCapped(d, 'demo', 'test:job', { x: 1 })).toEqual({
      deferred: true,
      run_after: '2027-01-01',
    });
    await runJob({ ...d, dataDir: '/tmp' }, 'deferred:run');
    expect(ran).toHaveLength(0);
    d.setNow('2027-01-01T04:30:00Z');
    await runJob({ ...d, dataDir: '/tmp' }, 'deferred:run');
    expect(ran).toEqual([{ x: 1, business: 'demo' }]);
    expect((await d.db.query('select * from deferred_jobs')).rows).toHaveLength(0);
  });
});
