import { getAgent } from '../db/entities.js';
import { createPlatformTicket } from '../harness/tickets.js';
import { pnl } from '../ledger/pnl.js';
import { insertNotification } from '../notifier/notify.js';
import { registerJob } from '../scheduler/jobs.js';
import { registerCallSpec } from '../workflows/calls.js';
import { registerWorkflow } from '../workflows/index.js';
import { demandWeeks, measuredLines, runningExperiments, weekBefore } from './evidence.js';

export const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['objectives', 'tickets', 'note_to_owner'],
  properties: {
    objectives: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['agent', 'objective', 'metric'],
        properties: {
          agent: { type: 'string' },
          objective: { type: 'string', maxLength: 200 },
          metric: { type: 'string', maxLength: 100 },
        },
      },
    },
    tickets: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['agent', 'repo', 'title', 'dod', 'objective_index'],
        properties: {
          agent: { type: 'string' },
          repo: { type: 'string' },
          title: { type: 'string', maxLength: 100 },
          dod: { type: 'string', maxLength: 200 },
          objective_index: { type: 'integer', minimum: 0 },
        },
      },
    },
    note_to_owner: { type: 'string', maxLength: 600 },
  },
};
registerCallSpec('weekly_plan', 'plan', {
  prompt_file: 'weekly_plan.md',
  response_schema: PLAN_SCHEMA,
});

export interface Plan {
  objectives: { agent: string; objective: string; metric: string }[];
  tickets: { agent: string; repo: string; title: string; dod: string; objective_index: number }[];
  note_to_owner: string;
}

const PLANNED_AGENTS = ['engineer', 'growth'];

/** The code rules for a weekly plan. Every reason returned fails the plan. */
export function planRules(p: Plan, activeAgents: string[], repos: string[]): string[] {
  const r: string[] = [];
  for (const o of p.objectives) {
    if (!PLANNED_AGENTS.includes(o.agent))
      r.push(`objective for ${o.agent}: only engineer and growth get objectives`);
    else if (!activeAgents.includes(o.agent))
      r.push(`objective for ${o.agent}, whose team is paused`);
  }
  for (const a of activeAgents) {
    const n = p.objectives.filter((o) => o.agent === a).length;
    if (n !== 1) r.push(`${a} must have exactly one objective (has ${n})`);
  }
  if (p.tickets.length > 5) r.push(`at most 5 tickets (has ${p.tickets.length})`);
  p.tickets.forEach((t, i) => {
    if (t.agent !== 'engineer')
      r.push(`ticket ${i} is for ${t.agent}: tickets are for engineer only`);
    if (!repos.includes(t.repo))
      r.push(`ticket ${i} names repo ${t.repo}, which is not in repos.yaml`);
    if (!Number.isInteger(t.objective_index) || !p.objectives[t.objective_index])
      r.push(`ticket ${i} points at objective ${t.objective_index}, which does not exist`);
  });
  return r;
}

/** Agents among engineer and growth whose team is not paused. */
async function activeAgents(db: import('../db/pool.js').Queryable, businessId: string) {
  const r = await db.query<{ slug: string }>(
    `select a.slug from agents a join teams t on t.id = a.team_id
      where a.business_id = $1 and a.slug = any($2) and not t.paused order by a.slug`,
    [businessId, PLANNED_AGENTS],
  );
  return r.rows.map((x) => x.slug);
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

// weekly_plan.
registerWorkflow('weekly_plan', async (ctx) => {
  const { deps, business } = ctx.rc;
  const now = deps.clock();
  const week = weekBefore(now, 0);
  const lastWeek = weekBefore(now, 1);
  const agents = await activeAgents(deps.db, business.id);
  const repos = Object.keys(deps.config.repos(business.slug));
  const agentWeeks = [];
  for (const a of agents) {
    const agent = await getAgent(deps.db, business.id, a);
    const obj = await deps.db.query(
      `select objective, metric from objectives where agent_id = $1 and week = $2
        order by (source = 'owner') desc, created_at desc limit 1`,
      [agent.id, lastWeek],
    );
    const counts = await deps.db.query(
      `select count(*) filter (where status = 'done')::int as done,
              count(*) filter (where status = 'cancelled')::int as cancelled
         from ticket_meta where agent_id = $1 and updated_at >= $2 and updated_at < $3`,
      [agent.id, new Date(now.getTime() - 7 * 86_400_000), now],
    );
    agentWeeks.push({ agent: a, last_objective: obj.rows[0] ?? null, ...counts.rows[0] });
  }
  const experiments = (await runningExperiments(deps.db, business.id)).map((e) => ({
    hypothesis: e.hypothesis,
    metric: e.metric,
    started_at: e.started_at,
  }));
  const measured = await measuredLines(deps.db, business.id);
  const r = await ctx.call({
    call: 'plan',
    prompt_file: 'weekly_plan.md',
    vars: {
      goal: deps.config.business(business.slug).goal,
      agents: agents.join(', ') || '(none)',
      repos: repos.join(', '),
      last_week: lastWeek,
      pnl: json(await pnl(deps, business.slug, lastWeek)),
      demand: json(await demandWeeks(deps, business.id)),
      agent_weeks: json(agentWeeks),
      experiments: experiments.length ? json(experiments) : '(none)',
      measured: measured.length ? measured.join('\n') : '(none)',
    },
    response_schema: PLAN_SCHEMA,
    validate: (p) => planRules(p as Plan, agents, repos),
  });
  const plan = r.parsed as Plan;

  const objectiveIds = await ctx.once('objectives', async () => {
    const ids: string[] = [];
    for (const o of plan.objectives) {
      const agent = await getAgent(deps.db, business.id, o.agent);
      const owner = await deps.db.query(
        `select id from objectives where agent_id = $1 and week = $2 and source = 'owner'
          order by created_at desc limit 1`,
        [agent.id, week],
      );
      if (owner.rows[0]) {
        ids.push(owner.rows[0].id);
        continue;
      }
      const ins = await deps.db.query(
        `insert into objectives (business_id, agent_id, week, objective, metric, source)
         values ($1, $2, $3, $4, $5, 'chief') returning id`,
        [business.id, agent.id, week, o.objective, o.metric],
      );
      ids.push(ins.rows[0].id);
    }
    return ids;
  });

  const ticketIds = await ctx.once('tickets', async () => {
    const ids: string[] = [];
    for (const t of plan.tickets) {
      const created = await createPlatformTicket(deps.cp, {
        business: business.slug,
        agent: 'engineer',
        type: 'pull_request',
        repo: t.repo,
        title: t.title,
        dod: t.dod,
        goal: objectiveIds[t.objective_index],
      });
      ids.push(created.id);
    }
    return ids;
  });

  await ctx.once('notification', async () => {
    const stale = await deps.db.query(
      `select p.id, p.title from owner_decisions d join proposals p on p.id = d.proposal_id
        where p.business_id = $1 and d.outcome_at is null and d.created_at < $2
        order by d.created_at, p.id`,
      [business.id, new Date(now.getTime() - 14 * 86_400_000)],
    );
    const lines = [
      `Weekly plan ${week}`,
      '',
      'Objectives:',
      ...plan.objectives.map((o) => `- ${o.agent}: ${o.objective} (metric: ${o.metric})`),
      '',
      'Tickets:',
      ...(plan.tickets.length ? plan.tickets.map((t) => `- ${t.title}`) : ['- none']),
      '',
      plan.note_to_owner,
    ];
    if (stale.rows.length)
      lines.push(
        '',
        'Decisions older than 14 days with no outcome (countersign decision outcome <id>):',
        ...stale.rows.map((s) => `- ${s.id.slice(0, 8)} ${s.title}`),
      );
    await insertNotification(deps.db, {
      businessId: business.id,
      kind: 'weekly_plan',
      body: lines.join('\n'),
      dedupeKey: `weekly_plan:${business.id}:${week}`,
    });
    return true;
  });
  return {
    summary: `${objectiveIds.length} objectives and ${ticketIds.length} tickets for ${week}`,
  };
});

// chief:weekly: Mondays 05:00 UTC, one weekly_plan ticket per business that is not
// paused and has no stop review open.
registerJob('chief:weekly', {
  schedule: '0 5 * * 1',
  async run(deps) {
    const week = weekBefore(deps.clock(), 0);
    const created: string[] = [];
    const rows = await deps.db.query<{ slug: string }>(
      `select slug from businesses where not paused and not stop_review_open order by slug`,
    );
    for (const { slug } of rows.rows) {
      const title = `Weekly plan ${week}`;
      const existing = await deps.cp.listAssignedTickets(slug, 'chief');
      if (existing.some((t) => t.title === title)) continue;
      const t = await createPlatformTicket(deps.cp, {
        business: slug,
        agent: 'chief',
        type: 'weekly_plan',
        title,
      });
      created.push(t.id);
    }
    return { created };
  },
});
