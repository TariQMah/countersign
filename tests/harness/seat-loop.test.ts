import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runOnce } from '../../src/harness/run.js';
import { HELLO_PATCH, seatSetup, writeFile, type SeatSetup } from '../helpers/seat.js';

describe('seat loop and run lifecycle', () => {
  let s: SeatSetup;
  afterEach(async () => s?.deps.testDb.drop());

  const count = async (sql: string, args: unknown[] = []) =>
    Number((await s.deps.db.query(sql, args)).rows[0].n);

  it('a valid pull_request ticket becomes a pull request with the run recorded', async () => {
    s = await seatSetup();
    const patch = writeFile(s.dir, 'hello.patch', HELLO_PATCH);
    s.setSeat(['--patch', patch, '--print', 'RESULT: done', '--usage', '1200:300']);
    const id = await s.createTicket();
    const r = await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    expect(r).toMatchObject({ result: 'ran', status: 'succeeded', ticket_id: id });

    const runs = await s.deps.db.query('select * from runs where ticket_id = $1', [id]);
    expect(runs.rows).toHaveLength(1);
    expect(runs.rows[0].status).toBe('succeeded');
    // The run also makes the L1 and L3 reviewer calls (one step each) and merges.
    expect(runs.rows[0].step_count).toBe(3);
    expect(runs.rows[0].checkpoint).toMatchObject({ pr_number: 1, head_sha: s.branchHead(id) });
    expect(runs.rows[0].checkpoint.base_sha).toMatch(/^[0-9a-f]{40}$/);

    const usage = await s.deps.db.query('select * from seat_usage');
    expect(usage.rows).toHaveLength(1);
    expect(usage.rows[0]).toMatchObject({
      seat: 'codex',
      effort: 'medium',
      tokens_in: 1200,
      tokens_out: 300,
      exit_code: 0,
    });

    expect(s.githost.prs).toHaveLength(1);
    expect(s.githost.prs[0]).toMatchObject({
      title: 'Add HELLO.md',
      headRef: `t/${id}`,
      baseRef: 'main',
    });
    expect(s.githost.prs[0].body).toBe(
      `Ticket: ${id}\n\nHELLO.md exists and contains the word hello`,
    );

    const comments = await s.deps.cp.listComments(id);
    expect(comments.some((c) => c.body === `PR: ${s.githost.prs[0].url}`)).toBe(true);
    const meta = await s.deps.db.query(
      'select status, tier from ticket_meta where ticket_id = $1',
      [id],
    );
    expect(meta.rows[0]).toEqual({ status: 'done', tier: 1 });
    expect(s.githost.merges).toHaveLength(1);
    expect(s.deps.cp.statusOf(id)).toBe('done');

    // The commit on the pushed branch carries the ticket message and the engineer author.
    const log = execFileSync('git', ['log', '-1', '--format=%an <%ae>|%s', `t/${id}`], {
      cwd: s.bare,
      encoding: 'utf8',
    }).trim();
    expect(log).toBe(`platform-engineer <engineer@platform.invalid>|${id}: Add HELLO.md`);
  });

  it('a ticket with no front-matter block, seen three times', async () => {
    s = await seatSetup();
    const id = await s.createTicket({ body: 'Please add a hello file.' });
    for (let i = 0; i < 3; i++) await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    const comments = await s.deps.cp.listComments(id);
    expect(comments).toHaveLength(1);
    expect(comments[0].body).toContain('type: pull_request');
    expect(comments[0].body).toContain('does not begin with a --- line');
    const meta = await s.deps.db.query(
      'select ticket_type, status, tier from ticket_meta where ticket_id = $1',
      [id],
    );
    expect(meta.rows[0]).toEqual({ ticket_type: 'invalid', status: 'awaiting_owner', tier: 0 });
    expect(await count('select count(*) as n from runs')).toBe(0);
  });

  it('the seat sees exactly PATH, HOME, LANG and CODEX_HOME', async () => {
    s = await seatSetup();
    const patch = writeFile(s.dir, 'hello.patch', HELLO_PATCH);
    const envFile = join(s.dir, 'env.txt');
    s.setSeat(['--patch', patch, '--print', 'RESULT: done', '--env-out', envFile]);
    await s.createTicket();
    await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    expect(readFileSync(envFile, 'utf8').trim().split('\n')).toEqual([
      'CODEX_HOME',
      'HOME',
      'LANG',
      'PATH',
    ]);
  });

  it('the seat exits 1', async () => {
    s = await seatSetup();
    s.setSeat(['--print', 'RESULT: done', '--exit', '1']);
    const id = await s.createTicket();
    const r = await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    expect(r).toMatchObject({ status: 'failed' });
    const comments = await s.deps.cp.listComments(id);
    expect(comments.some((c) => c.body.startsWith('ESCALATION:'))).toBe(true);
    const meta = await s.deps.db.query('select status from ticket_meta where ticket_id = $1', [id]);
    expect(meta.rows[0].status).toBe('awaiting_owner');
    expect(s.githost.prs).toHaveLength(0);
  });

  it('a seat that prints RESULT: done but changes nothing fails', async () => {
    s = await seatSetup();
    const id = await s.createTicket();
    const r = await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    expect(r).toMatchObject({ status: 'failed' });
    const comments = await s.deps.cp.listComments(id);
    expect(comments.find((c) => c.body.startsWith('ESCALATION:'))?.body).toContain('no change');
  });

  it('countersign run for a paused agent', async () => {
    s = await seatSetup();
    await s.createTicket();
    await s.deps.db.query("update agents set paused = true where slug = 'engineer'");
    const r = await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    expect(r).toEqual({ result: 'paused' });
    expect(await count('select count(*) as n from runs')).toBe(0);
  });

  it('two runs started together for one ticket make exactly one runs row', async () => {
    s = await seatSetup();
    const patch = writeFile(s.dir, 'hello.patch', HELLO_PATCH);
    s.setSeat(['--patch', patch, '--print', 'RESULT: done']);
    const id = await s.createTicket();
    const { createPool } = await import('../../src/db/pool.js');
    const pool2 = createPool(s.deps.testDb.url);
    try {
      const [a, b] = await Promise.all([
        runOnce(s.deps, { business: 'demo', agent: 'engineer' }),
        runOnce({ ...s.deps, db: pool2 }, { business: 'demo', agent: 'engineer' }),
      ]);
      expect([a.result, b.result].filter((x) => x === 'ran')).toHaveLength(1);
    } finally {
      await pool2.end();
    }
    expect(await count('select count(*) as n from runs where ticket_id = $1', [id])).toBe(1);
  });
});
