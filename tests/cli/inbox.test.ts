import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inbox } from '../../src/cli/commands/inbox.js';
import { insertNotification } from '../../src/notifier/notify.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('countersign inbox', () => {
  let d: TestDeps;
  beforeAll(async () => {
    d = await makeDeps();
  });
  afterAll(async () => d.testDb.drop());

  it('lists the business notifications newest first, optionally by kind', async () => {
    const b = (await d.db.query("select id from businesses where slug = 'demo'")).rows[0].id;
    await insertNotification(d.db, {
      businessId: b,
      kind: 'digest',
      body: '1 draft for 2026-12-01',
    });
    await insertNotification(d.db, { businessId: b, kind: 'approval', body: 'Approve merge?' });
    const all = await inbox(d, { business: 'demo' });
    expect(all.notifications.map((n) => [n.kind, n.body, n.sent])).toEqual([
      ['approval', 'Approve merge?', false],
      ['digest', '1 draft for 2026-12-01', false],
    ]);
    expect((await inbox(d, { business: 'demo', kind: 'digest' })).notifications).toHaveLength(1);
  });
});
