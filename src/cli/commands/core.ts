import { readFileSync } from 'node:fs';
import { AGENTS } from '../../config/loader.js';
import { getAgent, getBusiness, resolveId, TEAM_OF_AGENT, TEAMS } from '../../db/entities.js';
import { withTx } from '../../db/pool.js';
import { PlatformError } from '../../errors.js';
import { BuiltinControlPlane } from '../../controlplane/builtin.js';
import { parseFrontMatter } from '../../harness/frontmatter.js';
import { createPlatformTicket, setTicketStatus } from '../../harness/tickets.js';
import type { Deps } from '../deps.js';

/** countersign business create: idempotent insert of the business, its three teams and three agents. */
export async function businessCreate(deps: Deps, slug: string) {
  const b = deps.config.business(slug);
  if (b.slug !== slug)
    throw new PlatformError('bad_config', `business.yaml slug is ${b.slug}, not ${slug}`);
  return withTx(deps.db, async (c) => {
    await c.query(
      `insert into businesses (slug, name, timezone) values ($1, $2, $3) on conflict (slug) do nothing`,
      [b.slug, b.name, b.timezone],
    );
    const biz = await getBusiness(c, slug);
    for (const team of TEAMS)
      await c.query(
        `insert into teams (business_id, slug) values ($1, $2) on conflict do nothing`,
        [biz.id, team],
      );
    for (const agent of AGENTS) {
      const team = await c.query('select id from teams where business_id = $1 and slug = $2', [
        biz.id,
        TEAM_OF_AGENT[agent],
      ]);
      await c.query(
        `insert into agents (business_id, team_id, slug) values ($1, $2, $3) on conflict do nothing`,
        [biz.id, team.rows[0].id, agent],
      );
    }
    const teams = await c.query('select slug from teams where business_id = $1 order by slug', [
      biz.id,
    ]);
    const agents = await c.query('select slug from agents where business_id = $1 order by slug', [
      biz.id,
    ]);
    return {
      business: biz.slug,
      id: biz.id,
      teams: teams.rows.map((r) => r.slug),
      agents: agents.rows.map((r) => r.slug),
    };
  });
}

const WEEK = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;

export async function objectiveSet(
  deps: Deps,
  o: { business: string; agent: string; week: string; objective: string; metric: string },
) {
  if (!WEEK.test(o.week)) throw new PlatformError('bad_week', 'week must look like 2026-W49');
  const biz = await getBusiness(deps.db, o.business);
  const agent = await getAgent(deps.db, biz.id, o.agent);
  const r = await deps.db.query(
    `insert into objectives (business_id, agent_id, week, objective, metric, source)
     values ($1, $2, $3, $4, $5, 'owner') returning id, week`,
    [biz.id, agent.id, o.week, o.objective, o.metric],
  );
  return { id: r.rows[0].id, business: o.business, agent: o.agent, week: o.week };
}

export async function ticketCreate(
  deps: Deps,
  o: {
    business: string;
    agent: string;
    type: string;
    title: string;
    dod: string;
    repo?: string;
    goal?: string;
    bodyFile?: string;
  },
) {
  const text = o.bodyFile ? readFileSync(o.bodyFile, 'utf8') : null;
  const t = await createPlatformTicket(deps.cp, {
    business: o.business,
    agent: o.agent,
    type: o.type,
    title: o.title,
    dod: o.dod,
    repo: o.repo ?? null,
    goal: o.goal ?? 'business',
    text,
  });
  return { ticket_id: t.id, title: t.title, agent: t.agent, business: t.businessSlug };
}

async function ticketId(deps: Deps, idOrPrefix: string): Promise<string> {
  return resolveId(deps.db, 'ticket_meta', 'ticket_id', idOrPrefix);
}

export async function ticketReopen(deps: Deps, idOrPrefix: string) {
  const id = await resolveTicket(deps, idOrPrefix);
  await setTicketStatus(deps.db, deps.cp, deps.clock, id, 'open', { bumpBounce: true });
  const r = await deps.db.query(
    'select status, bounce_count from ticket_meta where ticket_id = $1',
    [id],
  );
  const row = r.rows[0] ?? { status: 'open', bounce_count: 0 }; // not run yet: no ticket_meta row
  return { ticket_id: id, status: row.status, bounce_count: row.bounce_count };
}

export async function ticketCancel(deps: Deps, idOrPrefix: string) {
  const id = await resolveTicket(deps, idOrPrefix);
  await setTicketStatus(deps.db, deps.cp, deps.clock, id, 'cancelled');
  return { ticket_id: id, status: 'cancelled' };
}

/** Resolves a ticket ID or 8-character prefix, including built-in tickets that have not run yet. */
async function resolveTicket(deps: Deps, idOrPrefix: string): Promise<string> {
  try {
    return await ticketId(deps, idOrPrefix);
  } catch (e) {
    if (!(deps.cp instanceof BuiltinControlPlane)) throw e;
    return resolveId(deps.db, 'cp_tickets', 'id', idOrPrefix);
  }
}

/**
 * Tickets of a business, newest first. With the built-in control plane this lists every ticket;
 * with Paperclip it lists the tickets that have started a run (use Paperclip's dashboard for the rest).
 */
export async function ticketList(
  deps: Deps,
  o: { business: string; agent?: string; all?: boolean; limit?: string },
) {
  const limit = Number(o.limit ?? 50);
  if (deps.cp instanceof BuiltinControlPlane) {
    const rows = await deps.cp.list(o.business, { agent: o.agent, open: !o.all, limit });
    return {
      business: o.business,
      tickets: rows.map((t) => {
        const fm = parseFrontMatter(t.body);
        return {
          ticket_id: t.id,
          agent: t.agent,
          type: fm.ok ? fm.value.type : null,
          status: t.status,
          title: t.title,
          created_at: t.createdAt,
        };
      }),
    };
  }
  const r = await deps.db.query(
    `select m.ticket_id, m.ticket_type, m.status, a.slug as agent, m.created_at
     from ticket_meta m
     join agents a on a.id = m.agent_id
     join businesses b on b.id = m.business_id
     where b.slug = $1 and ($2::text is null or a.slug = $2)
       and ($3 or m.status not in ('done', 'cancelled'))
     order by m.created_at desc limit $4`,
    [o.business, o.agent ?? null, o.all ?? false, limit],
  );
  const tickets = [];
  for (const row of r.rows) {
    const t = await deps.cp.getTicket(row.ticket_id).catch(() => null);
    tickets.push({
      ticket_id: row.ticket_id,
      agent: row.agent,
      type: row.ticket_type,
      status: row.status,
      title: t?.title ?? null,
      created_at: (row.created_at as Date).toISOString(),
    });
  }
  return { business: o.business, tickets };
}

/** One ticket: its body, status, runs, model cost and comment thread. */
export async function ticketShow(deps: Deps, idOrPrefix: string) {
  const id = await resolveTicket(deps, idOrPrefix);
  const t = await deps.cp.getTicket(id);
  const meta = (
    await deps.db.query(
      `select ticket_type, tier, repo, definition_of_done, status, bounce_count
       from ticket_meta where ticket_id = $1`,
      [id],
    )
  ).rows[0] ?? {
    // Not run yet: the type comes from the front matter, the status from the control plane.
    ticket_type: ((fm) => (fm.ok ? fm.value.type : null))(parseFrontMatter(t.body)),
    status: deps.cp instanceof BuiltinControlPlane ? await deps.cp.statusOf(id) : null,
  };
  const runs = (
    await deps.db.query(
      'select id, status, step_count, created_at from runs where ticket_id = $1 order by created_at',
      [id],
    )
  ).rows.map((r) => ({ ...r, created_at: (r.created_at as Date).toISOString() }));
  const cost = (
    await deps.db.query(
      `select coalesce(sum(c.cost_musd), 0)::bigint as musd
       from llm_calls c join runs r on r.id = c.run_id where r.ticket_id = $1`,
      [id],
    )
  ).rows[0].musd as number;
  const comments = (await deps.cp.listComments(id)).map((c) => ({
    author: c.author,
    body: c.body,
    at: c.createdAt,
  }));
  return {
    ticket_id: id,
    title: t.title,
    agent: t.agent,
    business: t.businessSlug,
    ...meta,
    model_cost_usd: cost / 1_000_000,
    runs,
    comments,
    body: t.body,
  };
}

/** Adds an owner comment to a ticket. The agent reads it on its next run. */
export async function ticketComment(deps: Deps, idOrPrefix: string, text: string) {
  const id = await resolveTicket(deps, idOrPrefix);
  const c = await deps.cp.addComment(id, 'owner', text);
  return { ticket_id: id, comment_id: c.id };
}
