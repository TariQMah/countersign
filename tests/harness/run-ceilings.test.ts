import { afterEach, describe, expect, it } from 'vitest';
import { Dispatcher, type SpawnRun } from '../../src/harness/dispatcher.js';
import { runOnce } from '../../src/harness/run.js';
import { editYaml } from '../helpers/deps.js';
import { HELLO_PATCH, seatSetup, writeFile, type SeatSetup } from '../helpers/seat.js';

describe('run ceilings', () => {
  let s: SeatSetup | undefined;
  afterEach(async () => {
    await s?.deps.testDb.drop();
    s = undefined;
  });

  it('max_steps 1 and a failing first attempt: ceiling_hit, escalated, no further run', async () => {
    s = await seatSetup((dir) =>
      editYaml(dir, 'agents/engineer/models.yaml', (v) => {
        v.pull_request.max_steps = 1;
        return v;
      }),
    );
    s.setSeat(['--print', 'RESULT: done', '--exit', '1']);
    const id = await s.createTicket();
    const r = await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    expect(r).toMatchObject({ status: 'ceiling_hit' });
    const run = (
      await s.deps.db.query('select status, step_count from runs where ticket_id = $1', [id])
    ).rows;
    expect(run).toEqual([{ status: 'ceiling_hit', step_count: 1 }]);
    const comments = await s.deps.cp.listComments(id);
    expect(comments.find((c) => c.body.startsWith('ESCALATION:'))?.body).toContain('max_steps');
    expect((await s.deps.db.query('select status from ticket_meta')).rows[0].status).toBe(
      'awaiting_owner',
    );

    const started: string[] = [];
    const spawn: SpawnRun = (b, a) => {
      started.push(`${b}/${a}`);
      return { exited: Promise.resolve(0) };
    };
    expect(await new Dispatcher(s.deps, spawn).tick()).toEqual([]);
    expect(await runOnce(s.deps, { business: 'demo', agent: 'engineer' })).toEqual({
      result: 'idle',
    });
  });

  it('seat tokens count toward max_tokens', async () => {
    s = await seatSetup(
      (dir) =>
        editYaml(dir, 'agents/engineer/models.yaml', (v) => {
          v.pull_request.max_tokens = 1000;
          return v;
        }),
      { test: 'false' },
    );
    s.setSeat([
      '--patch',
      writeFile(s.dir, 'a.patch', HELLO_PATCH),
      '--print',
      'RESULT: done',
      '--usage',
      '900:200',
    ]);
    await s.createTicket();
    expect(await runOnce(s.deps, { business: 'demo', agent: 'engineer' })).toMatchObject({
      status: 'ceiling_hit',
    });
    const run = (await s.deps.db.query('select tokens_in, tokens_out from runs')).rows[0];
    expect(run).toEqual({ tokens_in: 900, tokens_out: 200 });
  });
});
