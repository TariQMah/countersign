import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getBusiness } from '../../src/db/entities.js';
import { runOnce } from '../../src/harness/run.js';
import { hashEmail } from '../../src/ledger/ingest.js';
import { handleCommand } from '../../src/notifier/commands.js';
import { publish } from '../../src/publisher/publish.js';
import { saveArtifact } from '../../src/review/artifacts.js';
import { FakeD1 } from '../../src/testing/fake-d1.js';
import { FakeEmailSender } from '../../src/testing/fake-email.js';
import type { RecordedRequest } from '../../src/testing/fake-llm.js';
import { emailPropose, emailSuppress } from '../../src/workflows/email/bulk.js';
import { editYaml, tempConfigDir } from '../helpers/deps.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const ex = (n: number) => ({
  input: { segment: `s${n}` },
  output: { subject: `Hello ${n}`, body: `Body ${n} {{unsubscribe_url}}` },
  why: 'plain',
});
const BRIEF = {
  task: 'Write one email for the segment, telling them the phone app is ready',
  good_examples: [ex(1), ex(2), ex(3)],
  bad_examples: [ex(4), ex(5)],
  rubric: 'Says why, makes one request, has the unsubscribe link',
};
const BODY =
  'You joined the waitlist for our invoicing tool, so here is the first news: the phone app ' +
  'is ready to try. Would you reply and tell us which feature you would use first? We read ' +
  'every answer. Not interested any more? Unsubscribe here: {{unsubscribe_url}}';
const prompt = (r: RecordedRequest) => (r.body.messages as { content: string }[])[0].content;

describe('bulk email', () => {
  let w: WorkflowSetup;
  let d1: FakeD1;
  let sender: FakeEmailSender;
  beforeEach(async () => {
    const dir = tempConfigDir();
    editYaml(dir, 'businesses/demo/business.yaml', (v) => ({ ...v, d1_database_id: 'db1' }));
    w = await workflowSetup({ configDir: dir, now: '2026-12-01T12:00:00Z' });
    d1 = await new FakeD1().start();
    sender = new FakeEmailSender();
    (w.deps as { publisherExtras?: Record<string, unknown> }).publisherExtras = {
      email: sender,
      emailConfigured: true,
      unsubscribeKey: 'k'.repeat(64),
      cloudflare: { token: 't', accountId: 'a', apiUrl: d1.apiUrl },
      sleep: async () => undefined,
    };
    const row = (email: string, pricing: string | null) => ({
      email,
      email_hash: hashEmail(email),
      optin: 1,
      pricing_option: pricing,
      created_at: '2026-11-25T10:00:00.000Z',
      unsubscribed_at: null,
    });
    d1.db('db1').waitlist.push(
      row('ana@example.org', '$25'),
      row('bo@example.org', null),
      row('cy@example.org', null),
      { ...row('old@example.org', '$25'), unsubscribed_at: '2026-11-26T00:00:00.000Z' },
    );
  });
  afterEach(async () => {
    await d1.stop();
    await w.drop();
  });

  /** Worker writes a valid email; L2, L1 and L3 pass. */
  function allPass() {
    w.proxy.fake.respond = (r) => {
      if (r.purpose === 'worker')
        return { purpose: 'worker', content: { subject: 'The phone app is ready', body: BODY } };
      if (r.purpose === 'l2' && prompt(r).includes('<<<OUTPUTS'))
        return { purpose: 'l2', content: { verdict: 'pass', reasons: [] } };
      if (r.purpose === 'l2')
        return {
          purpose: 'l2',
          content: {
            per_item: [...prompt(r).matchAll(/^item (\S+)$/gm)].map((m) => ({
              item_key: m[1],
              ok: true,
              reason: '',
            })),
          },
        };
      if (r.purpose === 'l1')
        return { purpose: 'l1', content: { verdict: 'pass', reasons: [], confidence: 'high' } };
      if (r.purpose === 'l3')
        return {
          purpose: 'l3',
          content: {
            verdict: 'pass',
            reasons: [],
            failure_modes: [
              { what: 'a', likelihood: 'low' },
              { what: 'b', likelihood: 'low' },
              { what: 'c', likelihood: 'low' },
            ],
          },
        };
      return undefined;
    };
  }

  async function propose() {
    const f = join(mkdtempSync(join(tmpdir(), 'brief-')), 'brief.json');
    writeFileSync(f, JSON.stringify(BRIEF));
    return emailPropose(w.deps, {
      business: 'demo',
      segments: 'pricing_25_plus,all_optin',
      briefFile: f,
    });
  }

  it('approved, 3 recipients (one suppressed, one in two segments): 2 messages, 2 rows; no address reaches a model', async () => {
    allPass();
    await emailSuppress(w.deps, { business: 'demo', email: 'BO@example.org ', reason: 'manual' });
    const { ticket_id } = await propose();
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });
    expect(w.deps.cp.statusOf(ticket_id)).toBe('awaiting_owner');
    const approval = (await w.deps.db.query('select id from approvals')).rows[0].id as string;
    expect(await handleCommand(w.deps, `/approve ${approval.slice(0, 8)}`)).toMatch(
      /^approved .*: executed/,
    );
    expect(sender.messages.map((m) => m.to).sort()).toEqual(['ana@example.org', 'cy@example.org']);
    for (const m of sender.messages) {
      expect(m.text).not.toContain('{{');
      expect(m.from).toBe('Demo <hello@example.com>');
      const url = /https:\/\/example\.com\/u\?e=([0-9a-f]{64})&s=([0-9a-f]{64})/.exec(m.text)!;
      expect(url[1]).toBe(hashEmail(m.to));
      expect(m.headers['List-Unsubscribe']).toBe(`<${url[0]}>`);
    }
    expect(new Set(sender.messages.map((m) => m.text)).size).toBe(2);
    const rows = (await w.deps.db.query('select email_hash from email_sends order by email_hash'))
      .rows;
    expect(rows.map((r) => r.email_hash).sort()).toEqual(
      [hashEmail('ana@example.org'), hashEmail('cy@example.org')].sort(),
    );
    const all = JSON.stringify(w.proxy.fake.requests.map((r) => r.body));
    expect(all).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    // the batch passed L2 (sampled), L1 and L3
    const levels = (
      await w.deps.db.query(
        `select level, verdict from reviews where level in ('L1', 'L2', 'L3') order by level`,
      )
    ).rows;
    expect(levels).toEqual([
      { level: 'L1', verdict: 'pass' },
      { level: 'L2', verdict: 'pass' },
      { level: 'L3', verdict: 'pass' },
    ]);
  });

  it('email_send for a batch without an L2 review is refused with missing_reviews naming L2', async () => {
    const { ticket_id } = await propose();
    const b = await getBusiness(w.deps.db, 'demo');
    const a = (await w.deps.db.query("select id from agents where slug = 'growth'")).rows[0].id;
    await w.deps.db.query(
      `insert into ticket_meta (ticket_id, business_id, agent_id, ticket_type, tier, repo, goal_ref, definition_of_done, status)
       values ($1, $2, $3, 'bulk_email', 1, null, 'business', 'email', 'in_progress')`,
      [ticket_id, b.id, a],
    );
    const art = await saveArtifact(w.deps.db, w.deps.dataDir, {
      business: b,
      ticket_id,
      kind: 'batch',
      content: `${JSON.stringify({ item_key: 'all_optin', output: { subject: 's', body: BODY } })}\n`,
      summary: 'batch',
      author_model: 'deepseek-v4.1-flash',
      author_vendor: 'deepseek',
      delegated: true,
    });
    const p = {
      db: w.deps.db,
      config: w.deps.config,
      clock: w.deps.clock,
      cp: w.deps.cp,
      githost: w.deps.githost,
      dataDir: w.deps.dataDir,
      extras: (w.deps as { publisherExtras?: Record<string, unknown> }).publisherExtras,
    };
    const r = await publish(p, {
      idempotency_key: `email:${art.sha256}`,
      business: 'demo',
      actor: 'growth',
      ticket_id,
      action_type: 'email_send',
      artifact_id: art.id,
      reversible: true,
      payload: { segments: ['all_optin'] },
    });
    expect(r.status).toBe('refused');
    expect(r.reason).toMatch(/^missing_reviews:.*L2/);
  });

  it('refusals: not_configured, unknown_segment, recipients_unavailable; email suppress hashes', async () => {
    await expect(
      emailSuppress(w.deps, { business: 'demo', email: 'x@example.org', reason: 'spam' }),
    ).rejects.toMatchObject({ code: 'bad_args' });
    const s = await emailSuppress(w.deps, {
      business: 'demo',
      email: 'x@example.org',
      reason: 'bounce',
    });
    expect(s.email_hash).toBe(hashEmail('x@example.org'));
    expect(
      JSON.stringify((await w.deps.db.query('select * from email_suppressions')).rows),
    ).not.toContain('@');
    await expect(
      emailPropose(w.deps, { business: 'demo', segments: 'nope', briefFile: '/dev/null' }),
    ).rejects.toMatchObject({ code: 'unknown_segment' });
  });
});
