import type { Deps } from '../cli/deps.js';
import { getBusiness } from '../db/entities.js';
import { localDate } from '../db/localtime.js';
import { PlatformError } from '../errors.js';
import { insertNotification } from '../notifier/notify.js';
import { registerJob } from '../scheduler/jobs.js';
import { usdToMusd } from './instruction.js';

function parseRule(date: string | undefined, budgetUsd: string | undefined) {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)))
    throw new PlatformError('bad_args', '--date must be YYYY-MM-DD');
  const usd = Number(budgetUsd);
  if (budgetUsd === undefined || budgetUsd === '' || !Number.isFinite(usd) || usd <= 0)
    throw new PlatformError('bad_args', '--budget-usd must be a number above 0');
  return { date, musd: usdToMusd(usd) };
}

/** countersign business stop-rule. */
export async function stopRuleSet(
  deps: Deps,
  o: { business: string; date: string; budgetUsd: string },
) {
  const r = parseRule(o.date, o.budgetUsd);
  const b = await getBusiness(deps.db, o.business);
  await deps.db.query('update businesses set stop_date = $2, stop_budget_musd = $3 where id = $1', [
    b.id,
    r.date,
    r.musd,
  ]);
  return { business: b.slug, stop_date: r.date, stop_budget_musd: r.musd };
}

/** countersign business continue: all three values are required. */
export async function businessContinue(
  deps: Deps,
  o: { business: string; reason?: string; date?: string; budgetUsd?: string },
) {
  if (!o.reason?.trim()) throw new PlatformError('reason_required', '--reason is required');
  const r = parseRule(o.date, o.budgetUsd);
  const b = await getBusiness(deps.db, o.business);
  await deps.db.query(
    `update businesses set stop_date = $2, stop_budget_musd = $3, stop_review_open = false where id = $1`,
    [b.id, r.date, r.musd],
  );
  await insertNotification(deps.db, {
    businessId: b.id,
    kind: 'business_stop_review',
    body: `${b.slug} continues until ${r.date} or $${(r.musd / 1_000_000).toFixed(2)} of costs. Reason: ${o.reason.trim()}`,
  });
  return { business: b.slug, stop_date: r.date, stop_budget_musd: r.musd, stop_review_open: false };
}

// business:stopcheck: daily 00:20 UTC.
registerJob('business:stopcheck', {
  schedule: '20 0 * * *',
  async run(deps) {
    const opened: string[] = [];
    const rows = await deps.db.query(
      `select * from businesses where not stop_review_open
          and (stop_date is not null or stop_budget_musd is not null) order by slug`,
    );
    for (const b of rows.rows) {
      const today = localDate(deps.clock(), b.timezone);
      const sums = (
        await deps.db.query(
          `select coalesce(sum(amount_musd) filter (where category = 'revenue'), 0) as revenue,
                  coalesce(sum(amount_musd) filter (where category <> 'revenue'), 0) as costs
             from ledger_entries where business_id = $1`,
          [b.id],
        )
      ).rows[0];
      const costs = Number(sums.costs);
      const byDate = b.stop_date !== null && today >= b.stop_date;
      const byBudget = b.stop_budget_musd !== null && costs >= Number(b.stop_budget_musd);
      if (!byDate && !byBudget) continue;
      await deps.db.query('update businesses set stop_review_open = true where id = $1', [b.id]);
      const demand = (
        await deps.db.query(
          `select step, count(*)::int as n from demand_events where business_id = $1 group by step`,
          [b.id],
        )
      ).rows;
      const count = (s: string) => demand.find((x) => x.step === s)?.n ?? 0;
      const usd = (m: number) => `$${(m / 1_000_000).toFixed(2)}`;
      await insertNotification(deps.db, {
        businessId: b.id,
        kind: 'business_stop_review',
        body: [
          `Stop review for ${b.slug}: ${byDate ? `the stop date ${b.stop_date} has come` : `costs reached the stop budget of ${usd(Number(b.stop_budget_musd))}`}.`,
          `Total revenue ${usd(Number(sums.revenue))}, total costs ${usd(costs)}.`,
          `Demand to date: ${count('signup')} signups, ${count('pricing_answer')} pricing answers, ${count('deposit')} deposits.`,
          'New ad campaigns and budget raises are refused until: countersign business continue --business ' +
            `${b.slug} --reason <text> --date <YYYY-MM-DD> --budget-usd <n>`,
        ].join('\n'),
      });
      opened.push(b.slug);
    }
    return { opened };
  },
});
