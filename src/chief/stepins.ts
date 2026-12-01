import { parseFrontMatter } from '../harness/frontmatter.js';
import { escalate } from '../harness/records.js';
import { RunSignal } from '../harness/escalation.js';
import { createPlatformTicket, setTicketStatus } from '../harness/tickets.js';
import { registerJob } from '../scheduler/jobs.js';
import { registerCallSpec } from '../workflows/calls.js';
import { registerWorkflow } from '../workflows/index.js';

export const STEPIN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'new_title', 'new_dod', 'note'],
  properties: {
    action: { type: 'string', enum: ['cancel', 'rewrite', 'escalate'] },
    new_title: { type: 'string', maxLength: 100 },
    new_dod: { type: 'string', maxLength: 200 },
    note: { type: 'string', maxLength: 300 },
  },
};
registerCallSpec('stepin', 'decide', { prompt_file: 'stepin.md', response_schema: STEPIN_SCHEMA });

interface Decision {
  action: 'cancel' | 'rewrite' | 'escalate';
  new_title: string;
  new_dod: string;
  note: string;
}

const STUCK_DAYS = 7;

// chief:stepins: every 30 minutes. One stepins row per condition and ticket, however
// often it runs, and one stepin ticket for chief per new row.
registerJob('chief:stepins', {
  schedule: '*/30 * * * *',
  async run(deps) {
    const now = deps.clock();
    const candidates = await deps.db.query<{
      ticket_id: string;
      business_id: string;
      slug: string;
      reason: string;
      dedupe_key: string;
    }>(
      `with active as (
         select m.*, b.slug from ticket_meta m join businesses b on b.id = m.business_id
          where m.status not in ('done', 'cancelled') and m.ticket_type <> 'stepin'
       )
       select ticket_id, business_id, slug, 'bounced ' || bounce_count || ' times' as reason,
              'bounce:' || ticket_id as dedupe_key
         from active where bounce_count >= 3
       union all
       select a.ticket_id, a.business_id, a.slug, count(*) || ' failed runs', 'failed:' || a.ticket_id
         from active a join runs r on r.ticket_id = a.ticket_id and r.status = 'failed'
        group by a.ticket_id, a.business_id, a.slug having count(*) >= 2
       union all
       select ticket_id, business_id, slug, status || ' for more than ${STUCK_DAYS} days',
              'stuck:' || ticket_id
         from active where status in ('open', 'in_progress') and created_at < $1
       order by dedupe_key`,
      [new Date(now.getTime() - STUCK_DAYS * 86_400_000)],
    );
    const created: string[] = [];
    for (const c of candidates.rows) {
      const ins = await deps.db.query(
        `insert into stepins (business_id, ticket_id, reason, dedupe_key) values ($1, $2, $3, $4)
         on conflict (dedupe_key) do nothing returning id`,
        [c.business_id, c.ticket_id, c.reason, c.dedupe_key],
      );
      if (!ins.rows[0]) continue;
      const t = await createPlatformTicket(deps.cp, {
        business: c.slug,
        agent: 'chief',
        type: 'stepin',
        title: `Step in: ${c.ticket_id.slice(0, 8)} ${c.reason}`,
        params: { stepin_id: ins.rows[0].id },
      });
      created.push(t.id);
    }
    return { created };
  },
});

// stepin.
registerWorkflow('stepin', async (ctx) => {
  const { deps, business } = ctx.rc;
  const stepinId = String(ctx.params.stepin_id ?? '');
  const s = (
    await deps.db.query('select * from stepins where id = $1 and business_id = $2', [
      stepinId,
      business.id,
    ])
  ).rows[0];
  if (!s) throw new RunSignal('cancel', `no step-in ${stepinId}`);
  if (s.handled_at) return { summary: 'already handled' };
  const target = await deps.cp.getTicket(s.ticket_id);
  const meta = (
    await deps.db.query('select * from ticket_meta where ticket_id = $1', [s.ticket_id])
  ).rows[0];
  const runs = (
    await deps.db.query(
      `select status, step_count, created_at from runs where ticket_id = $1 order by created_at desc limit 10`,
      [s.ticket_id],
    )
  ).rows;
  const comments = (await deps.cp.listComments(s.ticket_id)).slice(-10);
  const r = await ctx.call({
    call: 'decide',
    prompt_file: 'stepin.md',
    vars: {
      reason: s.reason,
      title: target.title,
      dod: meta.definition_of_done,
      runs: runs.length
        ? runs.map((x) => `${x.status} (${x.step_count} steps)`).join(', ')
        : 'none',
      comments: comments.length
        ? comments.map((c) => `[${c.author}] ${c.body}`).join('\n\n')
        : '(none)',
    },
    response_schema: STEPIN_SCHEMA,
    validate: (p) => {
      const d = p as Decision;
      return d.action === 'rewrite' && (!d.new_title.trim() || !d.new_dod.trim())
        ? ['rewrite needs new_title and new_dod']
        : [];
    },
  });
  const d = r.parsed as Decision;
  const result = await ctx.once('act', async () => {
    let created: string | null = null;
    if (d.action === 'cancel') {
      await deps.cp.addComment(s.ticket_id, 'chief', d.note);
      await setTicketStatus(deps.db, deps.cp, deps.clock, s.ticket_id, 'cancelled');
    } else if (d.action === 'rewrite') {
      await deps.cp.addComment(s.ticket_id, 'chief', `Rewritten: ${d.note}`);
      await setTicketStatus(deps.db, deps.cp, deps.clock, s.ticket_id, 'cancelled');
      const fm = parseFrontMatter(target.body);
      const t = await createPlatformTicket(deps.cp, {
        business: business.slug,
        agent: target.agent,
        type: meta.ticket_type,
        repo: meta.repo,
        goal: meta.goal_ref,
        title: d.new_title,
        dod: d.new_dod,
        params: fm.ok ? fm.value.params : null,
      });
      created = t.id;
    } else {
      await escalate(
        deps,
        { ticketId: s.ticket_id, businessId: business.id, title: target.title },
        `Chief of Staff step-in (${s.reason}): ${d.note}`,
      );
    }
    await deps.db.query('update stepins set decision = $2::jsonb, handled_at = $3 where id = $1', [
      s.id,
      JSON.stringify({ ...d, created_ticket: created }),
      deps.clock(),
    ]);
    return { created };
  });
  return {
    summary: `${d.action} ${s.ticket_id.slice(0, 8)}${result.created ? ` → ${result.created.slice(0, 8)}` : ''}`,
  };
});
