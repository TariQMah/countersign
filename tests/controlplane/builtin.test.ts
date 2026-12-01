import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BuiltinControlPlane, controlPlaneFromEnv } from '../../src/controlplane/builtin.js';
import { PaperclipControlPlane } from '../../src/controlplane/paperclip.js';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { controlPlaneConformance } from './conformance.js';

let db: TestDb | undefined;
const shared = async () => (db ??= await createTestDb());
afterAll(async () => db?.drop());

controlPlaneConformance('BuiltinControlPlane', async () => {
  const cp = new BuiltinControlPlane((await shared()).pool);
  return {
    cp,
    addOwnerComment: (id, body) => cp.addOwnerComment(id, body),
    businessSlug: 'demo',
    agents: ['engineer', 'growth'],
  };
});

describe('BuiltinControlPlane extras', () => {
  let cp: BuiltinControlPlane;
  beforeAll(async () => {
    cp = new BuiltinControlPlane((await shared()).pool);
  });

  it('an ID that is not a UUID gives not_found rather than a database error', async () => {
    await expect(cp.getTicket('PAP-12')).rejects.toMatchObject({ code: 'not_found' });
    await expect(cp.addComment('nope', 'engineer', 'x')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('list shows the newest first and can leave closed tickets out', async () => {
    const a = await cp.createTicket({ businessSlug: 'lst', agent: 'growth', title: 'a', body: '' });
    const b = await cp.createTicket({ businessSlug: 'lst', agent: 'growth', title: 'b', body: '' });
    await cp.mirrorStatus(a.id, 'done');
    expect((await cp.list('lst')).map((t) => [t.title, t.status])).toEqual([
      ['b', 'open'],
      ['a', 'done'],
    ]);
    expect((await cp.list('lst', { open: true })).map((t) => t.id)).toEqual([b.id]);
    expect(await cp.statusOf(a.id)).toBe('done');
  });
});

describe('controlPlaneFromEnv', () => {
  it('uses Paperclip when CONTROL_PLANE_URL is set and the built-in one otherwise', async () => {
    const pool = (await shared()).pool;
    expect(controlPlaneFromEnv(() => pool, { CONTROL_PLANE_URL: 'http://cp:3100' })).toBeInstanceOf(
      PaperclipControlPlane,
    );
    expect(controlPlaneFromEnv(() => pool, {})).toBeInstanceOf(BuiltinControlPlane);
  });

  it('does not open the database when Paperclip is used', () => {
    const cp = controlPlaneFromEnv(
      () => {
        throw new Error('database opened');
      },
      { CONTROL_PLANE_URL: 'http://cp:3100' },
    );
    expect(cp).toBeInstanceOf(PaperclipControlPlane);
  });
});
