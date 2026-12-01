import { getBusiness } from '../../db/entities.js';
import { PlatformError } from '../../errors.js';
import { insertNotification } from '../../notifier/notify.js';
import type { Deps } from '../deps.js';

/**
 * countersign adbudget set and /adbudget: the owner sets the monthly ad budget directly.
 * ad_budget_raise is for requests from an agent.
 */
export async function adBudgetSet(deps: Deps, o: { business: string; usd: string }) {
  const usd = Number(o.usd);
  if (o.usd === '' || !Number.isFinite(usd) || usd < 0)
    throw new PlatformError('bad_args', '--usd must be a number, 0 or more');
  const b = await getBusiness(deps.db, o.business);
  const next = Math.round(usd * 1_000_000);
  const old = Number(b.ad_budget_monthly_musd);
  await deps.db.query('update businesses set ad_budget_monthly_musd = $2 where id = $1', [
    b.id,
    next,
  ]);
  const fmt = (m: number) => `$${(m / 1_000_000).toFixed(2)}`;
  await insertNotification(deps.db, {
    businessId: b.id,
    kind: 'ad_budget',
    body: `Monthly ad budget for ${b.slug}: ${fmt(old)} → ${fmt(next)}`,
  });
  return { business: b.slug, old_musd: old, new_musd: next };
}
