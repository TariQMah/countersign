import type { Deps } from '../cli/deps.js';
import { getBusiness } from '../db/entities.js';
import { localDate, localTime, startOfLocalDay } from '../db/localtime.js';
import { createPlatformTicket } from '../harness/tickets.js';
import { insertNotification } from '../notifier/notify.js';
import { registerJob } from '../scheduler/jobs.js';
import { registerCallSpec } from '../workflows/calls.js';
import { registerWorkflow } from '../workflows/index.js';

export const CHECKIN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary'],
  properties: { summary: { type: 'string', maxLength: 800 } },
};
registerCallSpec('checkin', 'summarize', {
  prompt_file: 'checkin.md',
  response_schema: CHECKIN_SCHEMA,
});

const TITLE = 'Check-in';

/** Creates a checkin ticket for chief now (/report, countersign report daily). */
export async function createCheckin(deps: Deps, business: string) {
  const b = await getBusiness(deps.db, business);
  const date = localDate(deps.clock(), b.timezone);
  const t = await createPlatformTicket(deps.cp, {
    business: b.slug,
    agent: 'chief',
    type: 'checkin',
    title: `${TITLE} ${date}`,
  });
  return { ticket_id: t.id };
}

export interface CheckinNumbers {
  day: string;
  tickets_done: Record<string, number>;
  model_spend_musd: number;
  signups: number;
  pending_approvals: number;
  awaiting_owner: number;
}

/** The numbers for the previous local day (pending approvals and awaiting_owner: right now). */
export async function checkinNumbers(
  deps: Pick<Deps, 'db' | 'clock'>,
  b: { id: string; timezone: string },
): Promise<CheckinNumbers> {
  const to = startOfLocalDay(deps.clock(), b.timezone);
  const from = startOfLocalDay(new Date(to.getTime() - 12 * 3_600_000), b.timezone);
  const p = [b.id, from, to];
  const done = await deps.db.query<{ slug: string; n: number }>(
    `select a.slug, count(m.ticket_id)::int as n from agents a
       left join ticket_meta m on m.agent_id = a.id and m.status = 'done'
             and m.updated_at >= $2 and m.updated_at < $3
      where a.business_id = $1 group by a.slug order by a.slug collate "C"`,
    p,
  );
  const one = async (sql: string, params: unknown[]) =>
    Number((await deps.db.query(sql, params)).rows[0].n);
  return {
    day: localDate(from, b.timezone),
    tickets_done: Object.fromEntries(done.rows.map((r) => [r.slug, r.n])),
    model_spend_musd: await one(
      `select coalesce(sum(cost_musd), 0) as n from llm_calls
        where business_id = $1 and created_at >= $2 and created_at < $3`,
      p,
    ),
    signups: await one(
      `select count(*) as n from demand_events
        where business_id = $1 and step = 'signup' and occurred_at >= $2 and occurred_at < $3`,
      p,
    ),
    pending_approvals: await one(
      `select count(*) as n from approvals where business_id = $1 and status = 'pending'`,
      [b.id],
    ),
    awaiting_owner: await one(
      `select count(*) as n from ticket_meta where business_id = $1 and status = 'awaiting_owner'`,
      [b.id],
    ),
  };
}

export function numbersText(n: CheckinNumbers): string {
  return [
    `Tickets done: ${
      Object.entries(n.tickets_done)
        .map(([a, k]) => `${a} ${k}`)
        .join(', ') || 'none'
    }`,
    `Model spend: $${(n.model_spend_musd / 1_000_000).toFixed(2)}`,
    `Signups: ${n.signups}`,
    `Pending approvals: ${n.pending_approvals}`,
    `Tickets waiting for you: ${n.awaiting_owner}`,
  ].join('\n');
}

// checkin.
registerWorkflow('checkin', async (ctx) => {
  const { deps, business } = ctx.rc;
  const n = await ctx.once('numbers', () => checkinNumbers(deps, business));
  const r = await ctx.call({
    call: 'summarize',
    prompt_file: 'checkin.md',
    vars: { business: business.slug, day: n.day, numbers: numbersText(n) },
    response_schema: CHECKIN_SCHEMA,
  });
  const summary = (r.parsed as { summary: string }).summary;
  await ctx.once('notify', () =>
    insertNotification(deps.db, {
      businessId: business.id,
      kind: 'checkin',
      body: `${summary}\n\n${numbersText(n)}`,
      dedupeKey: `checkin:${ctx.rc.ticket.id}`,
    }),
  );
  return { summary: `check-in for ${n.day}` };
});

// chief:checkin: every 15 minutes; one checkin ticket per business and local date, at
// or after digest_time.
registerJob('chief:checkin', {
  schedule: '*/15 * * * *',
  async run(deps) {
    const created: string[] = [];
    const rows = await deps.db.query<{ id: string; slug: string; timezone: string }>(
      'select id, slug, timezone from businesses where not paused order by slug',
    );
    for (const b of rows.rows) {
      const cfg = deps.config.business(b.slug);
      const now = deps.clock();
      if (localTime(now, cfg.timezone) < cfg.digest_time) continue;
      const title = `${TITLE} ${localDate(now, cfg.timezone)}`;
      const open = await deps.cp.listAssignedTickets(b.slug, 'chief');
      if (open.some((t) => t.title === title)) continue;
      const ran = await deps.db.query(
        `select 1 from ticket_meta where business_id = $1 and ticket_type = 'checkin' and created_at >= $2 limit 1`,
        [b.id, startOfLocalDay(now, cfg.timezone)],
      );
      if (ran.rows.length) continue;
      const t = await createPlatformTicket(deps.cp, {
        business: b.slug,
        agent: 'chief',
        type: 'checkin',
        title,
      });
      created.push(t.id);
    }
    return { created };
  },
});
