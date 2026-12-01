import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleCommand } from '../../src/notifier/commands.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('owner budget command', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps();
  });
  afterEach(async () => d.testDb.drop());

  it('/adbudget sets the budget directly and states the old and new values', async () => {
    expect(await handleCommand(d, '/adbudget demo 20')).toBe(
      'ad budget for demo set to $20.00 a month',
    );
    expect(await handleCommand(d, '/adbudget demo 35.5')).toMatch(/\$35\.50/);
    const n = (
      await d.db.query(
        "select body from notifications where kind = 'ad_budget' order by created_at",
      )
    ).rows;
    expect(n.map((x) => x.body)).toEqual([
      'Monthly ad budget for demo: $0.00 → $20.00',
      'Monthly ad budget for demo: $20.00 → $35.50',
    ]);
    expect((await d.db.query('select ad_budget_monthly_musd from businesses')).rows[0]).toEqual({
      ad_budget_monthly_musd: 35_500_000,
    });
    expect(await handleCommand(d, '/adbudget demo')).toBe('usage: /adbudget <business> <usd>');
    expect(await handleCommand(d, '/adbudget demo -3')).toMatch(/^error bad_args/);
    expect((await d.db.query('select count(*)::int as n from publish_actions')).rows[0].n).toBe(0);
  });
});
