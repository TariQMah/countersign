import { PlatformError } from '../errors.js';
import type { Queryable } from './pool.js';

export interface BusinessRow {
  id: string;
  slug: string;
  name: string;
  timezone: string;
  monthly_ceiling_musd: number;
  ad_budget_monthly_musd: number;
  stop_date: string | null;
  stop_budget_musd: number | null;
  stop_review_open: boolean;
  paused: boolean;
}
export interface TeamRow {
  id: string;
  business_id: string;
  slug: string;
  monthly_ceiling_musd: number;
  paused: boolean;
}
export interface AgentRow {
  id: string;
  business_id: string;
  team_id: string;
  slug: string;
  monthly_ceiling_musd: number;
  paused: boolean;
}

/** Chief is in core, engineer in build, growth in market. */
export const TEAM_OF_AGENT: Record<string, string> = {
  chief: 'core',
  engineer: 'build',
  growth: 'market',
};
export const TEAMS = ['core', 'build', 'market'] as const;

export async function getBusiness(db: Queryable, slug: string): Promise<BusinessRow> {
  const r = await db.query<BusinessRow>('select * from businesses where slug = $1', [slug]);
  if (!r.rows[0]) throw new PlatformError('unknown_business', `no business ${slug}`);
  return r.rows[0];
}

export async function getBusinessById(db: Queryable, id: string): Promise<BusinessRow> {
  const r = await db.query<BusinessRow>('select * from businesses where id = $1', [id]);
  if (!r.rows[0]) throw new PlatformError('unknown_business', `no business ${id}`);
  return r.rows[0];
}

export async function getTeam(db: Queryable, businessId: string, slug: string): Promise<TeamRow> {
  const r = await db.query<TeamRow>('select * from teams where business_id = $1 and slug = $2', [
    businessId,
    slug,
  ]);
  if (!r.rows[0]) throw new PlatformError('unknown_team', `no team ${slug}`);
  return r.rows[0];
}

export async function getAgent(db: Queryable, businessId: string, slug: string): Promise<AgentRow> {
  const r = await db.query<AgentRow>('select * from agents where business_id = $1 and slug = $2', [
    businessId,
    slug,
  ]);
  if (!r.rows[0]) throw new PlatformError('unknown_agent', `no agent ${slug}`);
  return r.rows[0];
}

export async function getAgentById(db: Queryable, id: string): Promise<AgentRow> {
  const r = await db.query<AgentRow>('select * from agents where id = $1', [id]);
  if (!r.rows[0]) throw new PlatformError('unknown_agent', `no agent ${id}`);
  return r.rows[0];
}

/** Resolves a full ID or its first 8 characters against one text or uuid column. */
export async function resolveId(
  db: Queryable,
  table: string,
  column: string,
  idOrPrefix: string,
): Promise<string> {
  const exact = await db.query(
    `select ${column}::text as id from ${table} where ${column}::text = $1`,
    [idOrPrefix],
  );
  if (exact.rows[0]) return exact.rows[0].id;
  if (idOrPrefix.length < 8) throw new PlatformError('not_found', `no ${table} row ${idOrPrefix}`);
  const like = await db.query(
    `select ${column}::text as id from ${table} where ${column}::text like $1 limit 3`,
    [idOrPrefix.replace(/[%_\\]/g, '\\$&') + '%'],
  );
  if (like.rows.length === 0) throw new PlatformError('not_found', `no ${table} row ${idOrPrefix}`);
  if (like.rows.length > 1)
    throw new PlatformError(
      'ambiguous',
      `ambiguous ${like.rows.map((r: { id: string }) => r.id).join(' ')}`,
    );
  return like.rows[0].id;
}
