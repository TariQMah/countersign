import type { Deps } from '../cli/deps.js';
import { getBusiness } from '../db/entities.js';
import type { Queryable } from '../db/pool.js';
import { isoWeekRange, pnl } from '../ledger/pnl.js';

/** The newest planted miss count per level (a defect the reviewer passed). */
export async function plantedMisses(db: Queryable, level: 'L1' | 'L3'): Promise<number | null> {
  const r = await db.query(
    `select count(*) filter (where is_defect and verdict = 'pass')::int as misses
       from planted_results
      where batch_id = (select batch_id from planted_results where level = $1
                         order by created_at desc limit 1)`,
    [level],
  );
  const latest = await db.query('select 1 from planted_results where level = $1 limit 1', [level]);
  return latest.rows.length ? r.rows[0].misses : null;
}

export interface Scorecard {
  business: string;
  week: string;
  contribution_margin: number;
  cost_per_signup: number | 'no result yet';
  owner_minutes: number;
  review_misses: number;
  model_spend_share: number | null;
}

/** countersign scorecard: five numbers for one ISO week. */
export async function scorecard(deps: Deps, business: string, week: string): Promise<Scorecard> {
  const b = await getBusiness(deps.db, business);
  const { from, to } = isoWeekRange(week);
  const w = deps.config.audit().owner_minutes;
  const p = [b.id, from, to];
  const one = async (sql: string, params: unknown[] = p) =>
    Number((await deps.db.query(sql, params)).rows[0].n);
  const approvals = await one(
    `select count(*) as n from approvals
      where business_id = $1 and status in ('approved', 'denied') and decided_at >= $2 and decided_at < $3`,
  );
  const drafts = await one(
    `select count(*) as n from reddit_drafts d
      where d.business_id = $1 and d.decided_at >= $2 and d.decided_at < $3
        and exists (select 1 from reviews r where r.artifact_id = d.artifact_id and r.level = 'L4' and r.reviewer = 'human')`,
  );
  const objections = await one(
    `select count(*) as n from owner_decisions d join proposals pr on pr.id = d.proposal_id
      where pr.business_id = $1 and d.owner_choice is not null and pr.decided_at >= $2 and pr.decided_at < $3`,
  );
  const escalations = await one(
    `select count(*) as n from notifications
      where business_id = $1 and kind = 'escalation' and created_at >= $2 and created_at < $3`,
  );
  const instructions = await one(
    `select count(*) as n from proposals
      where business_id = $1 and from_owner and created_at >= $2 and created_at < $3`,
  );
  const incidents = await one(
    `select count(*) as n from incidents where business_id = $1 and created_at >= $2 and created_at < $3`,
  );
  const l1 = (await plantedMisses(deps.db, 'L1')) ?? 0;
  const l3 = (await plantedMisses(deps.db, 'L3')) ?? 0;
  const now = deps.clock();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const spend = await one(
    `select coalesce(sum(cost_musd), 0) as n from llm_calls where business_id = $1 and created_at >= $2`,
    [b.id, monthStart],
  );
  const ceiling = Number(b.monthly_ceiling_musd);
  const money = await pnl(deps, business, week);
  return {
    business,
    week,
    contribution_margin: money.contribution_margin,
    cost_per_signup: money.cost_per_signup,
    owner_minutes:
      approvals * w.approval +
      drafts * w.draft_decision +
      objections * w.objection_reply +
      escalations * w.escalation +
      instructions * w.instruction,
    review_misses: l1 + l3 + incidents,
    model_spend_share: ceiling > 0 ? spend / ceiling : null,
  };
}

export function scorecardText(s: Scorecard): string {
  const usd = (m: number) => `$${(m / 1_000_000).toFixed(2)}`;
  return [
    `Scorecard ${s.business} ${s.week}`,
    `contribution margin: ${usd(s.contribution_margin)}`,
    `cost per signup: ${typeof s.cost_per_signup === 'number' ? usd(s.cost_per_signup) : s.cost_per_signup}`,
    `owner minutes: ${s.owner_minutes}`,
    `review misses: ${s.review_misses}`,
    `model spend share: ${s.model_spend_share === null ? 'no ceiling set' : `${Math.round(s.model_spend_share * 100)}%`}`,
  ].join('\n');
}
