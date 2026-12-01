import { afterEach, describe, expect, it } from 'vitest';
import { Dispatcher, type SpawnRun } from '../../src/harness/dispatcher.js';
import { buildFrontMatter } from '../../src/harness/frontmatter.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('dispatcher', () => {
  let d: TestDeps;
  afterEach(async () => d?.testDb.drop());

  const body = buildFrontMatter({ type: 'pull_request', repo: 'product', dod: 'x' });

  function fakeSpawn(codes: number[] = []) {
    const calls: string[] = [];
    const resolvers: ((c: number) => void)[] = [];
    const spawn: SpawnRun = (b, a) => {
      calls.push(`${b}/${a}`);
      const code = codes.shift();
      return {
        exited: code === undefined ? new Promise((r) => resolvers.push(r)) : Promise.resolve(code),
      };
    };
    return { spawn, calls, finishAll: () => resolvers.splice(0).forEach((r) => r(0)) };
  }

  it('starts a run for an agent with an eligible ticket and never two for one agent', async () => {
    d = await makeDeps();
    await d.cp.createTicket({ businessSlug: 'demo', agent: 'engineer', title: 'a', body });
    await d.cp.createTicket({ businessSlug: 'demo', agent: 'engineer', title: 'b', body });
    const f = fakeSpawn();
    const disp = new Dispatcher(d, f.spawn);
    expect(await disp.tick()).toEqual(['demo/engineer']);
    expect(await disp.tick()).toEqual([]);
    f.finishAll();
    await disp.drain();
    expect(await disp.tick()).toEqual(['demo/engineer']);
    f.finishAll();
  });

  it('respects max_concurrent_runs, pauses and running runs', async () => {
    d = await makeDeps();
    for (const agent of ['engineer', 'growth', 'chief'])
      await d.cp.createTicket({ businessSlug: 'demo', agent, title: agent, body });
    const f = fakeSpawn();
    const disp = new Dispatcher(d, f.spawn);
    const first = await disp.tick();
    expect(first).toHaveLength(2); // max_concurrent_runs: 2
    f.finishAll();
    await disp.drain();

    await d.db.query("update teams set paused = true where slug = 'build'");
    const agentId = (await d.db.query("select id from agents where slug = 'growth'")).rows[0].id;
    await d.db.query(
      "insert into runs (ticket_id, agent_id, status) values ('other', $1, 'running')",
      [agentId],
    );
    expect(await disp.tick()).toEqual(['demo/chief']);
    f.finishAll();
  });

  it('an agent with no eligible ticket gets no run, and a failed child is not retried until the next interval', async () => {
    d = await makeDeps();
    const f = fakeSpawn([1]);
    const disp = new Dispatcher(d, f.spawn);
    expect(await disp.tick()).toEqual([]);
    await d.cp.createTicket({ businessSlug: 'demo', agent: 'growth', title: 'g', body });
    expect(await disp.tick()).toEqual(['demo/growth']);
    await disp.drain();
    expect(f.calls).toEqual(['demo/growth']);
    expect(disp.activeCount).toBe(0);
  });
});
