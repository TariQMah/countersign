import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addEvalTask } from '../../src/audit/evals.js';
import { recommend, replay } from '../../src/audit/replay.js';
import { getBusiness } from '../../src/db/entities.js';
import { runOnce } from '../../src/harness/run.js';
import { runJob } from '../../src/scheduler/runner.js';
import { addThread } from '../../src/workflows/reddit/source.js';
import { editYaml, tempConfigDir } from '../helpers/deps.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const RULE = { max_pass_drop_points: 1, cheaper_share: 0.8 };

describe('replay and shadow', () => {
  it('incumbent 90% at 1,000; A 89% at 700 is recommended; B 95% at 900 is not', () => {
    const inc = { pass_rate: 0.9, mean_cost_musd: 1000 };
    expect(recommend(inc, { pass_rate: 0.89, mean_cost_musd: 700 }, RULE)).toBe(true);
    expect(recommend(inc, { pass_rate: 0.95, mean_cost_musd: 900 }, RULE)).toBe(false);
    expect(recommend(inc, { pass_rate: 0.88, mean_cost_musd: 100 }, RULE)).toBe(false);
  });

  describe('with a database', () => {
    let w: WorkflowSetup;
    let dir: string;
    beforeEach(async () => {
      dir = tempConfigDir();
      w = await workflowSetup({ configDir: dir, now: '2026-12-10T10:00:00Z' });
    });
    afterEach(async () => w.drop());

    async function tasks(n: number) {
      const b = await getBusiness(w.deps.db, 'demo');
      for (let i = 0; i < n; i++)
        await addEvalTask(w.deps.db, {
          business_id: b.id,
          ticket_type: 'reddit_scan',
          input: {
            call: 'score',
            vars: {
              product_one_liner: 'An invoicing tool',
              subreddit: 'SaaS',
              thread_text: `thread ${i}`,
              pain_categories: 'pricing',
            },
            compare_keys: ['fit'],
          },
          expected: { fit: 4 },
          source: 'hand_labelled',
        });
    }

    it('replays the incumbent and candidates on eval tasks, with replay_results rows', async () => {
      await tasks(4);
      w.proxy.fake.respond = (r) => {
        if (r.purpose !== 'replay') return undefined;
        const m = String(r.body.model);
        const fit = m.includes('gpt-6-luna') ? 4 : m.includes('haiku') ? 2 : 4;
        return { purpose: 'replay', content: { fit, pain_category: 'pricing', pain_phrases: [] } };
      };
      const r = await replay(
        { ...w.deps, llm: w.proxy.llm },
        {
          business: 'demo',
          ticketType: 'reddit_scan',
          call: 'score',
          models: 'gpt-6.1-terra,haiku-5.5',
          efforts: 'low',
          n: 4,
        },
      );
      if (!('lines' in r)) throw new Error('deferred');
      expect(r.lines.map((l) => [l.model, l.pass_rate, l.incumbent])).toEqual([
        ['gpt-6-luna@none', 1, true],
        ['gpt-6.1-terra@low', 1, false],
        ['haiku-5.5@low', 0, false],
      ]);
      expect(r.lines[2].recommended).toBe(false);
      expect(
        (await w.deps.db.query('select count(*)::int as n from replay_results')).rows[0].n,
      ).toBe(12);
    });

    it('a pull_request replay needs an approved proposal', async () => {
      const o = {
        business: 'demo',
        ticketType: 'pull_request',
        call: 'seat',
        models: 'codex',
        efforts: 'high',
      };
      await expect(replay({ ...w.deps, llm: w.proxy.llm }, o)).rejects.toMatchObject({
        code: 'proposal_required',
      });
    });

    it('replay started when the cap is reached is deferred, then deferred:run runs it and the row is gone', async () => {
      editYaml(dir, 'businesses/demo/business.yaml', (v) => ({
        ...v,
        audit_tuning_monthly_cap_musd: 0,
      }));
      w.deps.config = new (w.deps.config.constructor as new (d: string) => typeof w.deps.config)(
        dir,
      );
      await tasks(1);
      const r = await replay(
        { ...w.deps, llm: w.proxy.llm },
        {
          business: 'demo',
          ticketType: 'reddit_scan',
          call: 'score',
          models: 'gpt-6.1-terra',
          efforts: 'low',
        },
      );
      expect(r).toEqual({ deferred: true, run_after: '2027-01-01' });
      expect((await w.deps.db.query('select job from deferred_jobs')).rows).toEqual([
        { job: 'replay' },
      ]);
      // next month the cap is room again
      editYaml(dir, 'businesses/demo/business.yaml', (v) => ({
        ...v,
        audit_tuning_monthly_cap_musd: 25_000_000,
      }));
      w.deps.config = new (w.deps.config.constructor as new (d: string) => typeof w.deps.config)(
        dir,
      );
      w.deps.setNow('2027-01-01T04:30:00Z');
      w.proxy.fake.defaults.replay = { fit: 4, pain_category: 'pricing', pain_phrases: [] };
      await runJob({ ...w.deps, llm: w.proxy.llm } as never, 'deferred:run');
      expect((await w.deps.db.query('select * from deferred_jobs')).rows).toHaveLength(0);
      expect(
        (await w.deps.db.query('select count(*)::int as n from replay_results')).rows[0].n,
      ).toBe(2);
    });

    it('shadow at 100%: the incumbent passes and the challenger fails: one shadow_results row, one shadow eval task, the incumbent result used', async () => {
      editYaml(dir, 'audit.yaml', (v) => ({
        ...v,
        shadow: {
          ticket_type: 'reddit_scan',
          call: 'score',
          challenger: { model: 'haiku-5.5', effort: 'low' },
          share_percent: 100,
        },
      }));
      w.deps.config = new (w.deps.config.constructor as new (d: string) => typeof w.deps.config)(
        dir,
      );
      await addThread(
        w.deps,
        'demo',
        'https://www.reddit.com/r/SaaS/comments/s1/x/',
        'Pricing hurts.',
      );
      w.proxy.fake.enqueue(
        {
          purpose: 'work',
          ticket_type: 'reddit_scan',
          content: { fit: 3, pain_category: 'pricing', pain_phrases: [] },
        },
        { purpose: 'shadow', content: 'not json' },
      );
      await w.ticket('growth', 'reddit_scan');
      expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
        status: 'succeeded',
      });
      const s = (await w.deps.db.query('select * from shadow_results')).rows;
      expect(s).toHaveLength(1);
      expect(s[0]).toMatchObject({
        incumbent_pass: true,
        challenger_pass: false,
        challenger_model: 'haiku-5.5',
      });
      const e = (await w.deps.db.query(`select source, input->>'call' as call from eval_tasks`))
        .rows;
      expect(e).toEqual([{ source: 'shadow', call: 'score' }]);
      expect((await w.deps.db.query('select fit from reddit_threads')).rows[0].fit).toBe(3);
    });
  });
});
