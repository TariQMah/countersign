import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleCommand } from '../../src/notifier/commands.js';
import { insertNotification } from '../../src/notifier/notify.js';
import { pollOnce, sendPending, splitMessage, Telegram } from '../../src/notifier/telegram.js';
import { FakeTelegram } from '../../src/testing/fake-telegram.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

const OWNER = '4242';

describe('notifier', () => {
  let d: TestDeps;
  let fake: FakeTelegram;
  let tg: Telegram;
  beforeEach(async () => {
    d = await makeDeps();
    fake = await new FakeTelegram().start();
    tg = new Telegram({ token: 'TOKEN', ownerChatId: OWNER, apiUrl: fake.url });
  });
  afterEach(async () => {
    await fake.stop();
    await d.testDb.drop();
  });

  it('/pause demo agent:growth and /ceiling demo team:market 40', async () => {
    expect(await handleCommand(d, '/pause demo agent:growth')).toBe('paused demo agent:growth');
    expect(
      (await d.db.query("select paused from agents where slug = 'growth'")).rows[0].paused,
    ).toBe(true);
    expect(await handleCommand(d, '/ceiling demo team:market 40')).toContain('$40.00');
    expect(
      (await d.db.query("select monthly_ceiling_musd from teams where slug = 'market'")).rows[0]
        .monthly_ceiling_musd,
    ).toBe(40_000_000);
    expect(await handleCommand(d, '/resume demo agent:growth')).toBe('resumed demo agent:growth');
    expect(await handleCommand(d, '/ceiling demo 100')).toContain('$100.00');
    expect(
      (await d.db.query('select monthly_ceiling_musd from businesses')).rows[0]
        .monthly_ceiling_musd,
    ).toBe(100_000_000);
  });

  it('any other text gets unknown command', async () => {
    expect(await handleCommand(d, 'hello')).toBe('unknown command');
    expect(await handleCommand(d, '/frobnicate demo')).toBe('unknown command');
  });

  it('two pending notifications are each sent once, in order, with sent_at set', async () => {
    const b = (await d.db.query('select id from businesses')).rows[0].id;
    await insertNotification(d.db, { businessId: b, kind: 'escalation', body: 'first' });
    await insertNotification(d.db, { businessId: b, kind: 'digest', body: 'second' });
    expect(await sendPending(d, tg)).toBe(2);
    expect(await sendPending(d, tg)).toBe(0);
    expect(fake.sent).toEqual([
      { chat_id: OWNER, text: '[escalation] first' },
      { chat_id: OWNER, text: '[digest] second' },
    ]);
    const rows = (await d.db.query('select sent_at from notifications')).rows;
    expect(rows.every((r) => r.sent_at !== null)).toBe(true);
  });

  it('long bodies are split into parts of at most 4,000 characters', () => {
    const parts = splitMessage('x'.repeat(9000));
    expect(parts.map((p) => p.length)).toEqual([4000, 4000, 1000]);
  });

  it('messages from another chat are ignored: no reply and no change', async () => {
    fake.message('999', '/ceiling demo 50');
    fake.message(OWNER, '/ceiling demo 50');
    expect(await pollOnce(d, tg, 0)).toBe(1);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].chat_id).toBe(OWNER);
    // A second poll does not see the same updates again.
    expect(await pollOnce(d, tg, 0)).toBe(0);
  });
});
