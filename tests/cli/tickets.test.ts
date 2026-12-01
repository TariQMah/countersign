import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ticketCancel,
  ticketComment,
  ticketCreate,
  ticketList,
  ticketShow,
} from '../../src/cli/commands/core.js';
import { BuiltinControlPlane } from '../../src/controlplane/builtin.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('ticket list, show and comment on the built-in control plane', () => {
  let t: TestDeps;
  let d: Omit<TestDeps, 'cp'> & { cp: BuiltinControlPlane };
  beforeAll(async () => {
    t = await makeDeps();
    d = { ...t, cp: new BuiltinControlPlane(t.db) };
  });
  afterAll(async () => t.testDb.drop());

  it('lists open tickets newest first, shows one with its thread, and records owner comments', async () => {
    const first = await ticketCreate(d, {
      business: 'demo',
      agent: 'engineer',
      type: 'pull_request',
      title: 'Add HELLO.md',
      dod: 'HELLO.md exists',
      repo: 'product',
    });
    t.setNow('2026-12-01T12:05:00Z');
    const second = await ticketCreate(d, {
      business: 'demo',
      agent: 'growth',
      type: 'reddit_scan',
      title: 'Scan pasted threads',
      dod: 'every thread scored',
    });

    const all = await ticketList(d, { business: 'demo' });
    expect(all.tickets.map((t) => [t.title, t.agent, t.status])).toEqual([
      ['Scan pasted threads', 'growth', 'open'],
      ['Add HELLO.md', 'engineer', 'open'],
    ]);
    expect((await ticketList(d, { business: 'demo', agent: 'engineer' })).tickets).toHaveLength(1);

    await ticketComment(d, first.ticket_id.slice(0, 8), 'Please also mention the licence.');
    const shown = await ticketShow(d, first.ticket_id);
    expect(shown).toMatchObject({
      ticket_id: first.ticket_id,
      title: 'Add HELLO.md',
      agent: 'engineer',
      ticket_type: 'pull_request',
      status: 'open',
      model_cost_usd: 0,
      runs: [],
      comments: [{ author: 'owner', body: 'Please also mention the licence.' }],
    });

    await ticketCancel(d, second.ticket_id);
    expect((await ticketList(d, { business: 'demo' })).tickets).toHaveLength(1);
    expect((await ticketList(d, { business: 'demo', all: true })).tickets).toHaveLength(2);
  });
});
