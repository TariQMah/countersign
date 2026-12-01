import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  businessCreate,
  objectiveSet,
  ticketCancel,
  ticketCreate,
  ticketReopen,
} from '../../src/cli/commands/core.js';
import { parseFrontMatter } from '../../src/harness/frontmatter.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('commands', () => {
  let d: TestDeps;
  beforeAll(async () => {
    d = await makeDeps();
  });
  afterAll(async () => d.testDb.drop());

  it('business create inserts three teams and three agents, and is idempotent', async () => {
    const again = await businessCreate(d, 'demo');
    expect(again.teams).toEqual(['build', 'core', 'market']);
    expect(again.agents).toEqual(['chief', 'engineer', 'growth']);
    const r = await d.db.query(
      `select a.slug as agent, t.slug as team from agents a join teams t on t.id = a.team_id order by a.slug`,
    );
    expect(r.rows).toEqual([
      { agent: 'chief', team: 'core' },
      { agent: 'engineer', team: 'build' },
      { agent: 'growth', team: 'market' },
    ]);
    const n = await d.db.query('select count(*)::int as n from businesses');
    expect(n.rows[0].n).toBe(1);
  });

  it('objective set inserts an owner objective and rejects a bad week', async () => {
    const o = await objectiveSet(d, {
      business: 'demo',
      agent: 'engineer',
      week: '2026-W49',
      objective: 'Ship the waitlist',
      metric: 'signups',
    });
    const r = await d.db.query('select source from objectives where id = $1', [o.id]);
    expect(r.rows[0].source).toBe('owner');
    await expect(
      objectiveSet(d, {
        business: 'demo',
        agent: 'engineer',
        week: '2026-49',
        objective: 'x',
        metric: 'y',
      }),
    ).rejects.toMatchObject({ code: 'bad_week' });
  });

  it('ticket create builds the front-matter block and appends the body file', async () => {
    const f = join(tmpdir(), `body-${process.pid}.md`);
    writeFileSync(f, 'Extra detail.');
    const t = await ticketCreate(d, {
      business: 'demo',
      agent: 'engineer',
      type: 'pull_request',
      title: 'Add HELLO.md',
      dod: 'HELLO.md exists and contains the word hello',
      repo: 'product',
      bodyFile: f,
    });
    const ticket = await d.cp.getTicket(t.ticket_id);
    const fm = parseFrontMatter(ticket.body);
    expect(fm.ok && fm.value).toEqual({
      type: 'pull_request',
      repo: 'product',
      goal: 'business',
      dod: 'HELLO.md exists and contains the word hello',
      params: null,
    });
    expect(ticket.body.endsWith('Extra detail.')).toBe(true);
  });

  it('ticket reopen and cancel change ticket_meta and mirror the status, accepting an 8-character prefix', async () => {
    const t = await d.cp.createTicket({
      businessSlug: 'demo',
      agent: 'engineer',
      title: 't',
      body: 'b',
    });
    const b = await d.db.query("select id from businesses where slug = 'demo'");
    const a = await d.db.query("select id from agents where slug = 'engineer'");
    await d.db.query(
      `insert into ticket_meta (ticket_id, business_id, agent_id, ticket_type, tier, goal_ref, definition_of_done, status)
       values ($1, $2, $3, 'invalid', 0, 'business', 't', 'awaiting_owner')`,
      [t.id, b.rows[0].id, a.rows[0].id],
    );
    const r = await ticketReopen(d, t.id.slice(0, 8));
    expect(r).toMatchObject({ ticket_id: t.id, status: 'open', bounce_count: 1 });
    expect(d.cp.statusOf(t.id)).toBe('open');
    await ticketCancel(d, t.id);
    expect(d.cp.statusOf(t.id)).toBe('cancelled');
    await expect(ticketCancel(d, 'zzzzzzzz')).rejects.toMatchObject({ code: 'not_found' });
  });
});
