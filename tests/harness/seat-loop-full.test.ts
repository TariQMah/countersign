import { afterEach, describe, expect, it } from 'vitest';
import { runOnce } from '../../src/harness/run.js';
import { HELLO_PATCH, seatSetup, writeFile, type SeatSetup } from '../helpers/seat.js';

const PASS_PATCH = HELLO_PATCH.replace(/HELLO\.md/g, 'PASS').replace('+hello', '+ok');
const MIGRATION_PATCH = HELLO_PATCH.replace(/HELLO\.md/g, 'db/migrations/0001_x.sql').replace(
  '+hello',
  '+select 1;',
);

describe('seat loop, full version', () => {
  let s: SeatSetup | undefined;
  afterEach(async () => {
    await s?.deps.testDb.drop();
    s = undefined;
  });

  const plan = (st: SeatSetup, patches: string[]) =>
    writeFile(
      st.dir,
      'plan.json',
      JSON.stringify(
        patches.map((p, i) => ({
          patch: writeFile(st.dir, `p${i}.patch`, p),
          print: 'RESULT: done',
        })),
      ),
    );

  it('L1 fails once and then passes', async () => {
    s = await seatSetup();
    s.setSeat([
      '--plan',
      plan(s, [HELLO_PATCH, PASS_PATCH]),
      '--prompt-file',
      writeFile(s.dir, 'prompts.txt', ''),
    ]);
    s.proxy.fake.enqueue({
      purpose: 'l1',
      content: { verdict: 'fail', reasons: ['no test for HELLO.md'], confidence: 'high' },
    });
    const id = await s.createTicket();
    const r = await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    expect(r).toMatchObject({ status: 'succeeded' });
    const run = (
      await s.deps.db.query('select revision_count, attempt_index from runs where ticket_id = $1', [
        id,
      ])
    ).rows[0];
    expect(run).toEqual({ revision_count: 1, attempt_index: 0 });
    const diffs = (
      await s.deps.db.query("select id from artifacts where kind = 'diff' and ticket_id = $1", [id])
    ).rows;
    expect(diffs).toHaveLength(2);
    expect(s.githost.prs).toHaveLength(1);
    expect(s.githost.merges).toHaveLength(1);
    expect(
      (await s.deps.db.query("select status from publish_actions where action_type = 'merge'"))
        .rows[0].status,
    ).toBe('executed');
    expect(
      (await s.deps.db.query('select status from ticket_meta where ticket_id = $1', [id])).rows[0]
        .status,
    ).toBe('done');
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(`${s.dir}/prompts.txt`, 'utf8').split('=====')[1]).toContain(
      'A reviewer rejected the change:\n- no test for HELLO.md',
    );
    const reviews = (
      await s.deps.db.query(
        "select level, verdict from reviews where level in ('L1','L3') order by created_at",
      )
    ).rows;
    expect(reviews).toEqual([
      { level: 'L1', verdict: 'fail' },
      { level: 'L1', verdict: 'pass' },
      { level: 'L3', verdict: 'pass' },
    ]);
  });

  it('a second rejection escalates (max_revisions 1)', async () => {
    s = await seatSetup();
    s.setSeat(['--plan', plan(s, [HELLO_PATCH, PASS_PATCH])]);
    const no = { verdict: 'fail', reasons: ['wrong'], confidence: 'high' };
    s.proxy.fake.enqueue({ purpose: 'l1', content: no }, { purpose: 'l1', content: no });
    const id = await s.createTicket();
    expect(await runOnce(s.deps, { business: 'demo', agent: 'engineer' })).toMatchObject({
      status: 'failed',
    });
    expect(
      (await s.deps.cp.listComments(id)).find((c) => c.body.startsWith('ESCALATION:'))?.body,
    ).toContain('reviewer rejected the change: wrong');
    expect(s.githost.merges).toHaveLength(0);
  });

  it('a failing L0 check climbs the escalation list with the reasons', async () => {
    s = await seatSetup(undefined, { test: 'test -f PASS' });
    s.setSeat(['--plan', plan(s, [HELLO_PATCH, PASS_PATCH])]);
    const id = await s.createTicket();
    expect(await runOnce(s.deps, { business: 'demo', agent: 'engineer' })).toMatchObject({
      status: 'succeeded',
    });
    expect(
      (await s.deps.db.query('select attempt_index from runs where ticket_id = $1', [id])).rows[0]
        .attempt_index,
    ).toBe(1);
    expect(
      (
        await s.deps.db.query(
          "select verdict from reviews where reviewer = 'l0:tests' order by created_at",
        )
      ).rows.map((x) => x.verdict),
    ).toEqual(['fail', 'pass']);
  });

  it('a migration diff is tier 2: the merge waits for the owner', async () => {
    s = await seatSetup();
    s.setSeat(['--patch', writeFile(s.dir, 'm.patch', MIGRATION_PATCH), '--print', 'RESULT: done']);
    const id = await s.createTicket();
    expect(await runOnce(s.deps, { business: 'demo', agent: 'engineer' })).toMatchObject({
      status: 'succeeded',
    });
    expect(
      (await s.deps.db.query('select status, tier from ticket_meta where ticket_id = $1', [id]))
        .rows[0],
    ).toEqual({ status: 'awaiting_owner', tier: 2 });
    expect((await s.deps.db.query('select status from approvals')).rows[0].status).toBe('pending');
  });

  it('an owner comment that arrives during the run ends it with the ticket open', async () => {
    s = await seatSetup();
    s.setSeat(['--patch', writeFile(s.dir, 'a.patch', HELLO_PATCH), '--print', 'RESULT: done']);
    const id = await s.createTicket();
    const original = s.deps.llm!;
    let once = false;
    s.deps.llm = async (req) => {
      if (req.purpose === 'l3' && !once) {
        once = true;
        await s!.deps.cp.addOwnerComment(id, 'also add a newline at the end');
      }
      return original(req);
    };
    expect(await runOnce(s.deps, { business: 'demo', agent: 'engineer' })).toMatchObject({
      status: 'succeeded',
    });
    expect(
      (await s.deps.db.query('select status from ticket_meta where ticket_id = $1', [id])).rows[0]
        .status,
    ).toBe('open');
    expect(s.githost.merges).toHaveLength(0);
    expect(
      (await s.deps.cp.listComments(id)).some((c) =>
        c.body.includes('new comments, continuing in next run'),
      ),
    ).toBe(true);
  });
});
