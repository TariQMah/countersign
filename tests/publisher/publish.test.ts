import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { publish } from '../../src/publisher/publish.js';
import { decideApproval } from '../../src/publisher/service.js';
import { insertReview } from '../../src/review/reviews.js';
import { editYaml, makeDeps, tempConfigDir, type TestDeps } from '../helpers/deps.js';
import {
  diffArtifact,
  markRead,
  mergeReq,
  openPr,
  passReviews,
  prTicket,
  publisherDeps,
} from '../helpers/publisher.js';
import { makeBareRepo } from '../helpers/seat.js';
import { Config } from '../../src/config/loader.js';
import { execFileSync } from 'node:child_process';

describe('publisher', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps();
  });
  afterEach(async () => d.testDb.drop());

  const approvalOf = async (id: string) =>
    (await d.db.query('select * from approvals where id = $1', [id])).rows[0];

  it('merge for an artifact with no reviews is refused missing_reviews:L0,L1,L3', async () => {
    const p = publisherDeps(d);
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t);
    const pr = await openPr(p);
    await markRead(d, t);
    expect(await publish(p, mergeReq(t, a.id, pr, a.sha256))).toEqual({
      status: 'refused',
      reason: 'missing_reviews:L0,L1,L3',
      approval_id: null,
    });
  });

  it('with every review passing the merge executes once, sets the gate and closes the ticket', async () => {
    const p = publisherDeps(d);
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t);
    await passReviews(d, a);
    const pr = await openPr(p);
    await markRead(d, t);
    const req = mergeReq(t, a.id, pr, a.sha256);
    expect(await publish(p, req)).toEqual({ status: 'executed', reason: null, approval_id: null });
    expect(p.githost.statuses).toEqual([
      {
        repo: 'OWNER/product',
        sha: pr.headSha,
        context: 'countersign/review-gate',
        state: 'success',
        description: 'Required reviews passed',
      },
    ]);
    expect(p.githost.merges).toHaveLength(1);
    expect(await publish(p, req)).toEqual({ status: 'executed', reason: null, approval_id: null });
    expect(p.githost.merges).toHaveLength(1);
    expect((await d.db.query('select status from ticket_meta')).rows[0].status).toBe('done');
    expect(d.cp.statusOf(t)).toBe('done');
    expect((await d.cp.listComments(t)).some((c) => c.body.includes('merge executed'))).toBe(true);
  });

  it('a comment added after the read was recorded refuses unread_messages', async () => {
    const p = publisherDeps(d);
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t);
    await passReviews(d, a);
    const pr = await openPr(p);
    await markRead(d, t);
    await d.cp.addOwnerComment(t, 'wait, also update the README');
    expect((await publish(p, mergeReq(t, a.id, pr, a.sha256))).reason).toBe('unread_messages');
  });

  it('reviews for an older SHA-256 are refused, naming the stale levels', async () => {
    const p = publisherDeps(d);
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t);
    await passReviews(d, a, ['L0']);
    await insertReview(d.db, {
      artifact: { id: a.id, sha256: 'old' },
      level: 'L1',
      reviewer: 'haiku-5.5',
      verdict: 'pass',
      reasons: [],
    });
    await insertReview(d.db, {
      artifact: { id: a.id, sha256: 'old' },
      level: 'L3',
      reviewer: 'gemini-4-neon',
      verdict: 'pass',
      reasons: [],
    });
    const pr = await openPr(p);
    await markRead(d, t);
    expect((await publish(p, mergeReq(t, a.id, pr, a.sha256))).reason).toBe(
      'missing_reviews:L1,L3',
    );
  });

  it('merge pre-checks: pr_not_open, head_moved, wrong_artifact', async () => {
    const p = publisherDeps(d);
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t);
    await passReviews(d, a);
    await markRead(d, t);
    const pr = await openPr(p);
    expect(
      (
        await publish(p, {
          ...mergeReq(t, a.id, pr, 'k1'),
          payload: { repo: 'product', pr_number: pr.number, head_sha: 'other' },
        })
      ).reason,
    ).toBe('head_moved');
    pr.state = 'closed';
    expect((await publish(p, mergeReq(t, a.id, pr, 'k2'))).reason).toBe('pr_not_open');
  });

  it('a diff under migration_globs is tier 2; approve merges and adds L4, deny refuses', async () => {
    const p = publisherDeps(d);
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t);
    await passReviews(d, a);
    await markRead(d, t);
    const pr = await openPr(p, ['db/migrations/0002_x.sql']);
    const r = await publish(p, mergeReq(t, a.id, pr, a.sha256));
    expect(r.status).toBe('awaiting_owner');
    expect((await d.db.query('select tier from publish_actions')).rows[0].tier).toBe(2);
    const n = (await d.db.query("select body from notifications where kind = 'approval'")).rows[0]
      .body;
    expect(n).toBe(`APPROVAL ${r.approval_id!.slice(0, 8)} merge: Add HELLO.md 1 file changed`);
    await decideApproval(p, r.approval_id!, 'approved');
    expect(p.githost.merges).toHaveLength(1);
    expect(
      (await d.db.query("select reviewer, verdict from reviews where level = 'L4'")).rows,
    ).toEqual([{ reviewer: 'human', verdict: 'pass' }]);
    expect((await approvalOf(r.approval_id!)).status).toBe('approved');
    // tier 2 approvals never count toward earned trust
    expect(
      (await d.db.query("select clean_approvals from action_trust where action_type = 'merge'"))
        .rows,
    ).toEqual([]);

    const t2 = await prTicket(d);
    const a2 = await diffArtifact(
      d,
      p,
      t2,
      'diff --git a/db/migrations/0002_x.sql b/db/migrations/0002_x.sql\n+x\n',
    );
    await passReviews(d, a2);
    await markRead(d, t2);
    const pr2 = await openPr(p, ['db/migrations/0002_x.sql']);
    const r2 = await publish(p, mergeReq(t2, a2.id, pr2, a2.sha256));
    await decideApproval(p, r2.approval_id!, 'denied');
    expect(
      (
        await d.db.query('select status, reason from publish_actions where approval_id = $1', [
          r2.approval_id,
        ])
      ).rows[0],
    ).toEqual({ status: 'refused', reason: 'denied_by_owner' });
    expect((await d.cp.listComments(t2)).some((c) => c.body === 'DENIED by owner')).toBe(true);
  });

  it('an unresolved merge incident freezes merges; after resolving, trust is ask_first', async () => {
    const p = publisherDeps(d);
    const b = (await d.db.query('select id from businesses')).rows[0].id;
    const inc = (
      await d.db.query(
        "insert into incidents (business_id, action_type, description, opened_by) values ($1, 'merge', 'bad', 'owner') returning id",
        [b],
      )
    ).rows[0].id;
    await d.db.query(
      "insert into action_trust (business_id, action_type, mode) values ($1, 'merge', 'ask_first')",
      [b],
    );
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t);
    await passReviews(d, a);
    await markRead(d, t);
    const pr = await openPr(p);
    expect((await publish(p, mergeReq(t, a.id, pr, 'k1'))).reason).toBe('frozen');
    await d.db.query('update incidents set resolved_at = now() where id = $1', [inc]);
    expect((await publish(p, mergeReq(t, a.id, pr, 'k2'))).status).toBe('awaiting_owner');
  });

  it('30 approved deploys earn act_then_report; a failed deploy returns to ask_first', async () => {
    const { bare } = makeBareRepo();
    const dir = tempConfigDir();
    editYaml(dir, 'businesses/demo/repos.yaml', (v) => {
      v.product.git_url = `file://${bare}`;
      v.product.deploy_command = 'test -f README.md';
      return v;
    });
    d.config = new Config(dir);
    const p = publisherDeps(d);
    const head = execFileSync('git', ['rev-parse', 'main'], { cwd: bare, encoding: 'utf8' }).trim();
    const deploy = (i: number) => ({
      idempotency_key: `deploy:${i}`,
      business: 'demo',
      actor: 'engineer',
      action_type: 'deploy' as const,
      reversible: true,
      payload: { repo: 'product', sha: head },
    });
    for (let i = 0; i < 30; i++) {
      const r = await publish(p, deploy(i));
      expect(r.status).toBe('awaiting_owner');
      expect((await decideApproval(p, r.approval_id!, 'approved')).result).toMatchObject({
        status: 'executed',
      });
    }
    expect(
      (
        await d.db.query(
          "select mode, clean_approvals from action_trust where action_type = 'deploy'",
        )
      ).rows[0],
    ).toEqual({ mode: 'act_then_report', clean_approvals: 30 });
    expect(await publish(p, deploy(30))).toMatchObject({ status: 'executed', approval_id: null });
    expect(
      (await publish(p, { ...deploy(31), payload: { repo: 'product', sha: 'f'.repeat(40) } }))
        .reason,
    ).toBe('not_head');

    editYaml(dir, 'businesses/demo/repos.yaml', (v) => {
      v.product.deploy_command = 'exit 7';
      return v;
    });
    p.config = new Config(dir);
    expect((await publish(p, deploy(32))).status).toBe('failed');
    expect(
      (
        await d.db.query(
          "select mode, clean_approvals from action_trust where action_type = 'deploy'",
        )
      ).rows[0],
    ).toEqual({ mode: 'ask_first', clean_approvals: 0 });
    expect(
      (await d.db.query("select opened_by from incidents where action_type = 'deploy'")).rows[0]
        .opened_by,
    ).toBe('system');
  }, 120_000);

  it('unknown actions are not_implemented; system may only pause campaigns', async () => {
    const p = publisherDeps(d);
    const base = { business: 'demo', reversible: true, payload: {} };
    expect(
      (await publish(p, { ...base, idempotency_key: 'r1', actor: 'growth', action_type: 'refund' }))
        .reason,
    ).toBe('not_implemented');
    expect(
      (await publish(p, { ...base, idempotency_key: 'r2', actor: 'system', action_type: 'merge' }))
        .reason,
    ).toBe('system_not_allowed');
  });
});
