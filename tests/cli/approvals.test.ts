import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { approvalsList, decide } from '../../src/cli/commands/approvals.js';
import { handleCommand } from '../../src/notifier/commands.js';
import { publisherClient } from '../../src/publisher/client.js';
import { publish } from '../../src/publisher/publish.js';
import { buildPublisher } from '../../src/publisher/service.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import {
  diffArtifact,
  markRead,
  mergeReq,
  openPr,
  passReviews,
  prTicket,
  publisherDeps,
} from '../helpers/publisher.js';

describe('approvals', () => {
  let d: TestDeps;
  let stop: () => Promise<void>;
  let deps: TestDeps & { publisher: ReturnType<typeof publisherClient> };
  let p: ReturnType<typeof publisherDeps>;
  beforeEach(async () => {
    d = await makeDeps();
    p = publisherDeps(d);
    const app = buildPublisher(p);
    await app.listen({ host: '127.0.0.1', port: 0 });
    stop = () => app.close();
    deps = Object.assign(d, {
      publisher: publisherClient(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`),
    });
  });
  afterEach(async () => {
    await stop();
    await d.testDb.drop();
  });

  async function pendingMerge(files = ['db/migrations/0002.sql']) {
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t, `diff --git a/f${Math.random()} b/f\n+x\n`);
    await passReviews(d, a);
    await markRead(d, t);
    const pr = await openPr(p, files);
    const r = await publish(p, mergeReq(t, a.id, pr, a.sha256));
    expect(r.status).toBe('awaiting_owner');
    return { ticket: t, approvalId: r.approval_id! };
  }

  it('list, then approve by 8-character prefix through the publisher', async () => {
    const { approvalId } = await pendingMerge();
    const list = await approvalsList(d, 'demo');
    expect(list.approvals).toHaveLength(1);
    expect(list.approvals[0]).toMatchObject({ id: approvalId, action_type: 'merge', tier: 2 });
    const r = await decide(deps, approvalId.slice(0, 8), 'approved');
    expect(r.result).toMatchObject({ status: 'executed' });
    expect(p.githost.merges).toHaveLength(1);
    expect((await approvalsList(d, 'demo')).approvals).toHaveLength(0);
    await expect(decide(deps, approvalId.slice(0, 8), 'approved')).rejects.toMatchObject({
      code: 'ambiguous',
    });
  });

  it('Telegram /deny and /approve; an unknown prefix answers ambiguous', async () => {
    const one = await pendingMerge();
    expect(await handleCommand(deps, `/deny ${one.approvalId.slice(0, 8)}`)).toBe(
      `denied ${one.approvalId.slice(0, 8)}: refused (denied_by_owner)`,
    );
    const two = await pendingMerge();
    expect(await handleCommand(deps, `/approve ${two.approvalId.slice(0, 8)}`)).toBe(
      `approved ${two.approvalId.slice(0, 8)}: executed`,
    );
    expect(await handleCommand(deps, '/approve zzzzzzzz')).toBe('ambiguous');
  });
});
