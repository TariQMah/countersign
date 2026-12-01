import { describe, expect, it } from 'vitest';
import type { ControlPlane } from '../../src/controlplane/port.js';

export interface ConformanceSetup {
  cp: ControlPlane;
  /** Adds a comment the way the owner would on the control plane's own screen. */
  addOwnerComment(ticketId: string, body: string): Promise<unknown>;
  businessSlug: string;
  /** Two distinct agent names that exist in the business. */
  agents: [string, string];
}

/** The conformance suite, run against any ControlPlane implementation. */
export function controlPlaneConformance(
  name: string,
  setup: () => Promise<ConformanceSetup>,
): void {
  describe(`ControlPlane conformance: ${name}`, () => {
    const unique = () => `conformance ${Math.random().toString(36).slice(2, 10)}`;

    it('create then get returns equal fields', async () => {
      const { cp, businessSlug, agents } = await setup();
      const input = {
        businessSlug,
        agent: agents[0],
        title: unique(),
        body: '---\ntype: x\n---\nhello',
      };
      const created = await cp.createTicket(input);
      expect(created).toMatchObject(input);
      const got = await cp.getTicket(created.id);
      expect(got).toEqual(created);
    });

    it('a ticket is listed for its own agent and not for another', async () => {
      const { cp, businessSlug, agents } = await setup();
      const t = await cp.createTicket({
        businessSlug,
        agent: agents[0],
        title: unique(),
        body: 'b',
      });
      const mine = await cp.listAssignedTickets(businessSlug, agents[0]);
      const other = await cp.listAssignedTickets(businessSlug, agents[1]);
      expect(mine.map((x) => x.id)).toContain(t.id);
      expect(other.map((x) => x.id)).not.toContain(t.id);
      await cp.mirrorStatus(t.id, 'cancelled');
    });

    it('listing is oldest first', async () => {
      const { cp, businessSlug, agents } = await setup();
      const a = await cp.createTicket({
        businessSlug,
        agent: agents[0],
        title: unique(),
        body: 'a',
      });
      await new Promise((r) => setTimeout(r, 20));
      const b = await cp.createTicket({
        businessSlug,
        agent: agents[0],
        title: unique(),
        body: 'b',
      });
      const ids = (await cp.listAssignedTickets(businessSlug, agents[0])).map((x) => x.id);
      expect(ids.indexOf(a.id)).toBeGreaterThanOrEqual(0);
      expect(ids.indexOf(a.id)).toBeLessThan(ids.indexOf(b.id));
      await cp.mirrorStatus(a.id, 'cancelled');
      await cp.mirrorStatus(b.id, 'cancelled');
    });

    it('two comments come back in order with their authors', async () => {
      const { cp, businessSlug, agents } = await setup();
      const t = await cp.createTicket({
        businessSlug,
        agent: agents[0],
        title: unique(),
        body: 'b',
      });
      await cp.addComment(t.id, 'engineer', 'first');
      await new Promise((r) => setTimeout(r, 20));
      await cp.addComment(t.id, 'system', 'second');
      const list = await cp.listComments(t.id);
      expect(list.map((c) => [c.author, c.body])).toEqual([
        ['engineer', 'first'],
        ['system', 'second'],
      ]);
      expect(list.every((c) => c.ticketId === t.id)).toBe(true);
      await cp.mirrorStatus(t.id, 'cancelled');
    });

    it('an unprefixed comment has author owner', async () => {
      const s = await setup();
      const t = await s.cp.createTicket({
        businessSlug: s.businessSlug,
        agent: s.agents[0],
        title: unique(),
        body: 'b',
      });
      await s.addOwnerComment(t.id, 'please also update the README');
      const list = await s.cp.listComments(t.id);
      expect(list).toHaveLength(1);
      expect(list[0].author).toBe('owner');
      expect(list[0].body).toBe('please also update the README');
      await s.cp.mirrorStatus(t.id, 'cancelled');
    });

    it("after mirrorStatus(id, 'done') the ticket is no longer listed", async () => {
      const { cp, businessSlug, agents } = await setup();
      const t = await cp.createTicket({
        businessSlug,
        agent: agents[0],
        title: unique(),
        body: 'b',
      });
      await cp.mirrorStatus(t.id, 'in_progress');
      expect((await cp.listAssignedTickets(businessSlug, agents[0])).map((x) => x.id)).toContain(
        t.id,
      );
      await cp.mirrorStatus(t.id, 'done');
      expect(
        (await cp.listAssignedTickets(businessSlug, agents[0])).map((x) => x.id),
      ).not.toContain(t.id);
    });

    it('an unknown ID gives not_found', async () => {
      const { cp } = await setup();
      await expect(cp.getTicket('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({
        code: 'not_found',
      });
    });
  });
}
