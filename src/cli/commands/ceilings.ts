import { getAgent, getBusiness, getTeam } from '../../db/entities.js';
import type { Queryable } from '../../db/pool.js';
import { PlatformError } from '../../errors.js';
import type { Deps } from '../deps.js';

export interface Target {
  business: string;
  team?: string;
  agent?: string;
}

interface Resolved {
  level: 'business' | 'team' | 'agent';
  table: 'businesses' | 'teams' | 'agents';
  id: string;
  label: string;
}

async function resolve(db: Queryable, t: Target): Promise<Resolved> {
  if (t.team && t.agent) throw new PlatformError('bad_args', 'give --team or --agent, not both');
  const b = await getBusiness(db, t.business);
  if (t.team) {
    const team = await getTeam(db, b.id, t.team);
    return { level: 'team', table: 'teams', id: team.id, label: `${b.slug} team:${team.slug}` };
  }
  if (t.agent) {
    const a = await getAgent(db, b.id, t.agent);
    return { level: 'agent', table: 'agents', id: a.id, label: `${b.slug} agent:${a.slug}` };
  }
  return { level: 'business', table: 'businesses', id: b.id, label: b.slug };
}

/** Parses a dollar amount into integer micro-dollars without floating-point error. */
export function usdToMusd(usd: string | number): number {
  const s = String(usd).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s))
    throw new PlatformError('bad_amount', `not a dollar amount: ${s}`);
  const [whole, frac = ''] = s.split('.');
  return Number(BigInt(whole) * 1_000_000n + BigInt((frac + '000000').slice(0, 6)));
}

/**
 * countersign ceiling set: monthly_ceiling_musd = n * 1,000,000. With allLevels, the business and
 * every one of its teams and agents get the same ceiling (the quickest way to start; each level
 * still pauses on its own when it reaches it).
 */
export async function ceilingSet(
  deps: Deps,
  t: Target & { usd: string | number; allLevels?: boolean },
) {
  if (t.allLevels) {
    if (t.team || t.agent)
      throw new PlatformError('bad_args', 'give --all-levels, or --team or --agent, not both');
    const b = await getBusiness(deps.db, t.business);
    const musd = usdToMusd(t.usd);
    for (const table of ['teams', 'agents'])
      await deps.db.query(`update ${table} set monthly_ceiling_musd = $2 where business_id = $1`, [
        b.id,
        musd,
      ]);
    await deps.db.query('update businesses set monthly_ceiling_musd = $2 where id = $1', [
      b.id,
      musd,
    ]);
    return { target: b.slug, level: 'all', monthly_ceiling_musd: musd };
  }
  const r = await resolve(deps.db, t);
  const musd = usdToMusd(t.usd);
  await deps.db.query(`update ${r.table} set monthly_ceiling_musd = $2 where id = $1`, [
    r.id,
    musd,
  ]);
  return { target: r.label, level: r.level, monthly_ceiling_musd: musd };
}

/** countersign ceiling show: each level's ceiling, month-to-date spend and paused flag. */
export async function ceilingShow(deps: Deps, business: string) {
  const b = await getBusiness(deps.db, business);
  const now = deps.clock();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const spend = await deps.db.query<{ actor: string; musd: number }>(
    `select actor, coalesce(sum(cost_musd), 0)::bigint as musd from llm_calls
     where business_id = $1 and created_at >= $2 group by actor`,
    [b.id, since],
  );
  const byActor = new Map(spend.rows.map((r) => [r.actor, Number(r.musd)]));
  const teams = await deps.db.query(
    'select id, slug, monthly_ceiling_musd, paused from teams where business_id = $1 order by slug',
    [b.id],
  );
  const agents = await deps.db.query(
    'select a.slug, a.team_id, a.monthly_ceiling_musd, a.paused from agents a where a.business_id = $1 order by a.slug',
    [b.id],
  );
  const total = [...byActor.values()].reduce((a, v) => a + v, 0);
  return {
    business: b.slug,
    month: now.toISOString().slice(0, 7),
    levels: [
      {
        level: 'business',
        name: b.slug,
        ceiling_musd: b.monthly_ceiling_musd,
        spent_musd: total,
        paused: b.paused,
      },
      ...teams.rows.map((t) => ({
        level: 'team',
        name: t.slug,
        ceiling_musd: t.monthly_ceiling_musd,
        spent_musd: agents.rows
          .filter((a) => a.team_id === t.id)
          .reduce((s, a) => s + (byActor.get(a.slug) ?? 0), 0),
        paused: t.paused,
      })),
      ...agents.rows.map((a) => ({
        level: 'agent',
        name: a.slug,
        ceiling_musd: a.monthly_ceiling_musd,
        spent_musd: byActor.get(a.slug) ?? 0,
        paused: a.paused,
      })),
    ],
  };
}

async function setPaused(deps: Deps, t: Target, paused: boolean) {
  const r = await resolve(deps.db, t);
  await deps.db.query(`update ${r.table} set paused = $2 where id = $1`, [r.id, paused]);
  return { target: r.label, level: r.level, paused };
}

/** countersign pause. */
export const pause = (deps: Deps, t: Target) => setPaused(deps, t, true);
/** countersign resume. If spend is still at or above the ceiling, the next call pauses it again. */
export const resume = (deps: Deps, t: Target) => setPaused(deps, t, false);
