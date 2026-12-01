import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { buildFrontMatter } from '../../src/harness/frontmatter.js';
import { findEligibleTicket, runOnce } from '../../src/harness/run.js';
import { registerWorkflow } from '../../src/workflows/index.js';
import { getAgent, getBusiness } from '../../src/db/entities.js';
import { editYaml } from '../helpers/deps.js';
import { openCeilings, startProxy, type ProxyHarness } from '../helpers/llm.js';
import { HELLO_PATCH, seatSetup, writeFile, type SeatSetup } from '../helpers/seat.js';

const PASS_PATCH = HELLO_PATCH.replace(/HELLO\.md/g, 'PASS').replace('+hello', '+ok');

describe('escalation engine', () => {
  let s: SeatSetup | undefined;
  let p: ProxyHarness | undefined;
  afterEach(async () => {
    await p?.stop();
    p = undefined;
    await s?.deps.testDb.drop();
    s = undefined;
  });

  const notifications = async (kind: string) =>
    (await s!.deps.db.query('select * from notifications where kind = $1', [kind])).rows;

  describe('kind seat_loop', () => {
    it('the first attempt fails its tests and the second passes', async () => {
      s = await seatSetup(undefined, { test: 'test -f PASS' });
      const plan = writeFile(
        s!.dir,
        'plan.json',
        JSON.stringify([
          { patch: writeFile(s!.dir, 'a.patch', HELLO_PATCH), print: 'RESULT: done' },
          { patch: writeFile(s!.dir, 'b.patch', PASS_PATCH), print: 'RESULT: done' },
        ]),
      );
      const prompts = writeFile(s!.dir, 'prompts.txt', '');
      s!.setSeat(['--plan', plan, '--prompt-file', prompts]);
      const id = await s!.createTicket();
      const r = await runOnce(s!.deps, { business: 'demo', agent: 'engineer' });
      expect(r).toMatchObject({ status: 'succeeded' });
      const run = (await s!.deps.db.query('select * from runs where ticket_id = $1', [id])).rows[0];
      expect(run.attempt_index).toBe(1);
      const usage = (
        await s!.deps.db.query('select seat, effort from seat_usage order by created_at')
      ).rows;
      expect(usage).toEqual([
        { seat: 'codex', effort: 'medium' },
        { seat: 'codex', effort: 'high' },
      ]);
      expect(s!.githost.prs).toHaveLength(1);
      const { readFileSync } = await import('node:fs');
      const second = readFileSync(prompts, 'utf8').split('=====')[1];
      expect(second).toContain('Previous attempt failed:');
    });

    it('every attempt fails', async () => {
      s = await seatSetup(undefined, { test: 'false' });
      s!.setSeat(['--patch', writeFile(s!.dir, 'a.patch', HELLO_PATCH), '--print', 'RESULT: done']);
      const id = await s!.createTicket();
      const r = await runOnce(s!.deps, { business: 'demo', agent: 'engineer' });
      expect(r).toMatchObject({ status: 'failed' });
      expect(
        (await s!.deps.cp.listComments(id)).some((c) => c.body.startsWith('ESCALATION:')),
      ).toBe(true);
      expect((await s!.deps.db.query('select status from ticket_meta')).rows[0].status).toBe(
        'awaiting_owner',
      );
      expect(await notifications('escalation')).toHaveLength(1);
    });

    it('a capped seat moves to the second seat, and with none escalates seat_capped', async () => {
      s = await seatSetup();
      s!.setSeat(['--print', 'Error: usage limit reached for this plan']);
      s!.addSeat('backup', [
        '--patch',
        writeFile(s!.dir, 'a.patch', HELLO_PATCH),
        '--print',
        'RESULT: done',
      ]);
      await s!.createTicket();
      const r = await runOnce(s!.deps, { business: 'demo', agent: 'engineer' });
      expect(r).toMatchObject({ status: 'succeeded' });
      expect(
        (await s!.deps.db.query('select seat from seat_usage order by created_at')).rows.map(
          (x) => x.seat,
        ),
      ).toEqual(['codex', 'backup']);

      await s!.deps.testDb.drop();
      s = await seatSetup();
      s!.setSeat(['--print', 'Rate limit exceeded']);
      const id = await s!.createTicket();
      expect(await runOnce(s!.deps, { business: 'demo', agent: 'engineer' })).toMatchObject({
        status: 'failed',
      });
      const esc = (await s!.deps.cp.listComments(id)).find((c) => c.body.startsWith('ESCALATION:'));
      expect(esc?.body).toBe('ESCALATION: seat_capped');
    });
  });

  describe('kind workflow', () => {
    const SCHEMA = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };

    async function workflowSetup(type: Record<string, unknown>) {
      s = await seatSetup((dir) => {
        editYaml(dir, 'agents/growth/models.yaml', () => ({ test_flow: type }));
        writeFileSync(
          `${dir}/prompts/test_flow.md`,
          'Answer the question as JSON.\n\n{{question}}\n',
        );
      });
      p = await startProxy(s!.deps);
      s!.deps.llm = p.llm;
      await openCeilings(s!.deps);
      registerWorkflow('test_flow', async (ctx) => {
        const r = await ctx.call({
          call: 'go',
          prompt_file: 'test_flow.md',
          vars: { question: 'why?' },
          response_schema: SCHEMA,
        });
        await ctx.once('record', async () => ({ model: r.model }));
        return { summary: `answered by ${r.model}` };
      });
      const t = await s!.deps.cp.createTicket({
        businessSlug: 'demo',
        agent: 'growth',
        title: 'test flow',
        body: buildFrontMatter({ type: 'test_flow', dod: 'answer' }),
      });
      return t.id;
    }

    const flow = (deferrable: boolean) => ({
      kind: 'workflow',
      visibility: 'internal',
      data_class: 'none',
      deferrable,
      max_steps: 20,
      max_tokens: 1_000_000,
      calls: {
        go: {
          max_output_tokens: 100,
          escalation: [
            { model: 'haiku-5.5', effort: 'low' },
            { model: 'haiku-5.5', effort: 'medium' },
            { model: 'gpt-6.1-terra', effort: 'low' },
          ],
        },
      },
    });

    it('the first answer fails its schema and the second step is called', async () => {
      const id = await workflowSetup(flow(false));
      p!.fake.enqueue(
        { purpose: 'work', content: 'not json' },
        { purpose: 'work', content: { answer: 'because' } },
      );
      const r = await runOnce(s!.deps, { business: 'demo', agent: 'growth' });
      expect(r).toMatchObject({ status: 'succeeded' });
      const bodies = p!.fake.requests.map((x) => [
        x.body.model,
        (x.body.reasoning as { effort: string }).effort,
      ]);
      expect(bodies).toEqual([
        ['anthropic/claude-haiku-5.5', 'low'],
        ['anthropic/claude-haiku-5.5', 'medium'],
      ]);
      const run = (await s!.deps.db.query('select * from runs where ticket_id = $1', [id])).rows[0];
      expect(run.step_count).toBe(2);
      expect(run.checkpoint.calls['go#1']).toMatchObject({
        parsed: { answer: 'because' },
        model: 'haiku-5.5',
        vendor: 'anthropic',
        step: 1,
      });
      expect(run.checkpoint.once.record).toEqual({ model: 'haiku-5.5' });
      expect(
        (await s!.deps.db.query('select status from ticket_meta where ticket_id = $1', [id]))
          .rows[0].status,
      ).toBe('done');
      const second = p!.fake.requests[1].body.messages as { content: string }[];
      expect(second[0].content).toContain('Your previous answer was rejected');
    });

    it('not deferrable, provider_error moves to the next step with a different model', async () => {
      await workflowSetup(flow(false));
      p!.fake.enqueue(
        { purpose: 'work', error: 500 },
        { purpose: 'work', content: { answer: 'ok' } },
      );
      expect(await runOnce(s!.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
        status: 'succeeded',
      });
      expect(p!.fake.requests.map((x) => x.body.model)).toEqual([
        'anthropic/claude-haiku-5.5',
        'openai/gpt-6.1-terra',
      ]);
    });

    it('deferrable, provider_error requeues; after 6 requeued runs the next one fails and escalates', async () => {
      const id = await workflowSetup(flow(true));
      for (let i = 0; i < 7; i++) p!.fake.enqueue({ purpose: 'work', error: 503 });
      const biz = await getBusiness(s!.deps.db, 'demo');
      const growth = await getAgent(s!.deps.db, biz.id, 'growth');
      let now = new Date('2026-12-01T12:00:00Z').getTime();
      for (let i = 0; i < 6; i++) {
        s!.deps.setNow(new Date(now));
        expect(await runOnce(s!.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
          status: 'requeued',
        });
        expect(
          (await s!.deps.db.query('select status from ticket_meta where ticket_id = $1', [id]))
            .rows[0].status,
        ).toBe('open');
        s!.deps.setNow(new Date(now + 29 * 60_000));
        expect(await findEligibleTicket(s!.deps, biz, growth)).toBeNull();
        now += 31 * 60_000;
      }
      s!.deps.setNow(new Date(now));
      expect(await findEligibleTicket(s!.deps, biz, growth)).not.toBeNull();
      expect(await runOnce(s!.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
        status: 'failed',
      });
      expect(
        (await s!.deps.db.query('select status from ticket_meta where ticket_id = $1', [id]))
          .rows[0].status,
      ).toBe('awaiting_owner');
      expect(await notifications('escalation')).toHaveLength(1);
      expect(
        (await s!.deps.db.query("select count(*)::int as n from runs where status = 'requeued'"))
          .rows[0].n,
      ).toBe(6);
    });

    it('on_fail: cancel cancels the ticket instead of escalating', async () => {
      const id = await workflowSetup({ ...flow(false), on_fail: 'cancel' });
      for (let i = 0; i < 3; i++) p!.fake.enqueue({ purpose: 'work', content: 'nope' });
      expect(await runOnce(s!.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
        status: 'failed',
      });
      expect(
        (await s!.deps.db.query('select status from ticket_meta where ticket_id = $1', [id]))
          .rows[0].status,
      ).toBe('cancelled');
      expect(await notifications('escalation')).toHaveLength(0);
    });
  });
});
