import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ceilingSet,
  ceilingShow,
  pause,
  resume,
  usdToMusd,
} from '../../src/cli/commands/ceilings.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { req, startProxy, type ProxyHarness } from '../helpers/llm.js';

describe('ceilings and pausing', () => {
  let d: TestDeps;
  let p: ProxyHarness;
  beforeEach(async () => {
    d = await makeDeps();
    p = await startProxy(d);
  });
  afterEach(async () => {
    await p.stop();
    await d.testDb.drop();
  });

  it('--all-levels sets the business, every team and every agent at once', async () => {
    expect(await ceilingSet(d, { business: 'demo', usd: '20', allLevels: true })).toEqual({
      target: 'demo',
      level: 'all',
      monthly_ceiling_musd: 20_000_000,
    });
    const shown = await ceilingShow(d, 'demo');
    expect(shown.levels).toHaveLength(7);
    expect(shown.levels.every((l) => l.ceiling_musd === 20_000_000)).toBe(true);
    await expect(
      ceilingSet(d, { business: 'demo', agent: 'growth', usd: '1', allLevels: true }),
    ).rejects.toMatchObject({ code: 'bad_args' });
  });

  it('parses dollars into integer micro-dollars', () => {
    expect(usdToMusd('40')).toBe(40_000_000);
    expect(usdToMusd(0.5)).toBe(500_000);
    expect(usdToMusd('1.000001')).toBe(1_000_001);
    expect(() => usdToMusd('-1')).toThrow();
  });

  it('sets ceilings at each level and shows spend', async () => {
    await ceilingSet(d, { business: 'demo', usd: 100 });
    await ceilingSet(d, { business: 'demo', team: 'market', usd: 40 });
    await ceilingSet(d, { business: 'demo', agent: 'growth', usd: 30 });
    p.fake.enqueue({ purpose: 'work', usage: { prompt: 1000, completion: 500 } });
    await p.llm(req());
    const show = await ceilingShow(d, 'demo');
    expect(show.levels.find((l) => l.level === 'business')).toMatchObject({
      ceiling_musd: 100_000_000,
      spent_musd: 3500,
    });
    expect(show.levels.find((l) => l.level === 'team' && l.name === 'market')).toMatchObject({
      ceiling_musd: 40_000_000,
      spent_musd: 3500,
    });
    expect(show.levels.find((l) => l.level === 'team' && l.name === 'build')).toMatchObject({
      spent_musd: 0,
    });
    expect(show.levels.find((l) => l.name === 'growth')).toMatchObject({
      ceiling_musd: 30_000_000,
      paused: false,
    });
  });

  it('pause and resume; a resumed agent still over its ceiling is paused again by the next call', async () => {
    await ceilingSet(d, { business: 'demo', usd: 100 });
    await ceilingSet(d, { business: 'demo', team: 'market', usd: 100 });
    await pause(d, { business: 'demo', agent: 'growth' });
    expect(
      (await d.db.query("select paused from agents where slug = 'growth'")).rows[0].paused,
    ).toBe(true);
    await resume(d, { business: 'demo', agent: 'growth' });
    // growth's own ceiling is 0, so the next call pauses it again
    await expect(p.llm(req())).rejects.toMatchObject({ code: 'ceiling_reached' });
    expect(
      (await d.db.query("select paused from agents where slug = 'growth'")).rows[0].paused,
    ).toBe(true);
    await pause(d, { business: 'demo', team: 'build' });
    expect((await d.db.query("select paused from teams where slug = 'build'")).rows[0].paused).toBe(
      true,
    );
  });

  it('rejects --team with --agent and unknown names', async () => {
    await expect(
      pause(d, { business: 'demo', team: 'build', agent: 'engineer' }),
    ).rejects.toMatchObject({ code: 'bad_args' });
    await expect(pause(d, { business: 'demo', agent: 'nobody' })).rejects.toMatchObject({
      code: 'unknown_agent',
    });
  });
});
