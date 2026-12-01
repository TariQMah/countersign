import { PlatformError } from '../../errors.js';
import { log } from '../../log.js';
import { readArtifact } from '../../review/artifacts.js';
import type { EmailSender } from '../email/port.js';
import { resolveSegments, unsubscribeUrl, type Recipient } from '../email/recipients.js';
import { registerHandler } from '../registry.js';
import type { HandlerContext } from '../types.js';

/** What the email handler needs from the publisher's extras. */
export interface EmailExtras {
  email?: EmailSender;
  /** True when EMAIL_API_KEY is set. */
  emailConfigured?: boolean;
  unsubscribeKey?: string;
  cloudflare?: { token: string; accountId: string; apiUrl?: string; fetch?: typeof fetch };
  /** Waits between sends; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

const extras = (ctx: HandlerContext) => (ctx.deps.extras ?? {}) as EmailExtras;

interface BatchLine {
  item_key: string;
  output: { subject: string; body: string };
}

function batchOf(ctx: HandlerContext): Map<string, BatchLine['output']> {
  const text = readArtifact(ctx.deps.dataDir, ctx.artifact!).content;
  const out = new Map<string, BatchLine['output']>();
  for (const line of text.split('\n').filter(Boolean)) {
    const l = JSON.parse(line) as BatchLine;
    out.set(l.item_key, l.output);
  }
  return out;
}

const segmentNames = (ctx: HandlerContext) =>
  Array.isArray(ctx.req.payload.segments)
    ? (ctx.req.payload.segments as unknown[]).map(String)
    : [];

async function recipients(ctx: HandlerContext): Promise<Map<string, Recipient[]>> {
  const cf = extras(ctx).cloudflare;
  const dbId = ctx.deps.config.business(ctx.business.slug).d1_database_id;
  if (!cf?.token || !dbId) throw new PlatformError('recipients_unavailable', 'no D1 database');
  return resolveSegments(
    cf,
    dbId,
    ctx.deps.config.segments(ctx.business.slug)!.segments,
    segmentNames(ctx),
    ctx.deps.clock(),
  );
}

/** Recipients in payload order, each once, minus the suppressed. */
async function plan(ctx: HandlerContext) {
  const bySegment = await recipients(ctx);
  const suppressed = new Set(
    (
      await ctx.db.query<{ email_hash: string }>(
        'select email_hash from email_suppressions where business_id = $1',
        [ctx.business.id],
      )
    ).rows.map((r) => r.email_hash),
  );
  const taken = new Set<string>();
  const sends: { segment: string; r: Recipient }[] = [];
  for (const seg of segmentNames(ctx))
    for (const r of bySegment.get(seg) ?? []) {
      if (taken.has(r.email_hash) || suppressed.has(r.email_hash)) continue;
      taken.add(r.email_hash);
      sends.push({ segment: seg, r });
    }
  return sends;
}

// email_send.
registerHandler('email_send', {
  async preChecks(ctx) {
    const x = extras(ctx);
    if (!x.emailConfigured || !x.email || !x.unsubscribeKey) return { refuse: 'not_configured' };
    if (ctx.artifact?.kind !== 'batch') return { refuse: 'wrong_artifact' };
    const segs = ctx.deps.config.segments(ctx.business.slug);
    const names = segmentNames(ctx);
    const batch = batchOf(ctx);
    if (!names.length || !segs || names.some((n) => !segs.segments[n] || !batch.has(n)))
      return { refuse: 'unknown_segment' };
    let count: number;
    try {
      count = (await plan(ctx)).length;
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'email recipients unavailable');
      return { refuse: 'recipients_unavailable' };
    }
    const recent = (
      await ctx.db.query(
        `select count(*)::int as n from email_sends where business_id = $1 and sent_at >= $2`,
        [ctx.business.id, new Date(ctx.deps.clock().getTime() - 7 * 86_400_000)],
      )
    ).rows[0].n as number;
    if (count + recent > ctx.deps.config.platform().email.human_above_7d)
      return { needsOwner: true };
    return {};
  },
  async execute(ctx) {
    const x = extras(ctx);
    const cfg = ctx.deps.config.platform().email;
    const from = ctx.deps.config.segments(ctx.business.slug)!.email_from;
    const landing = ctx.deps.config.business(ctx.business.slug).landing_url;
    const batch = batchOf(ctx);
    const sends = await plan(ctx);
    const sleep = x.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const gap = Math.ceil(1000 / cfg.rate_per_second);
    let sent = 0;
    let failed = 0;
    for (const [i, s] of sends.entries()) {
      if (i > 0) await sleep(gap);
      const url = unsubscribeUrl(landing, x.unsubscribeKey!, s.r.email_hash);
      const fill = (t: string) =>
        t.replaceAll('{{email}}', s.r.email).replaceAll('{{unsubscribe_url}}', url);
      const content = batch.get(s.segment)!;
      try {
        await x.email!.send({
          from,
          to: s.r.email,
          subject: fill(content.subject),
          text: fill(content.body),
          headers: { 'List-Unsubscribe': `<${url}>` },
        });
      } catch (e) {
        failed++;
        log.warn({ err: (e as Error).message, segment: s.segment }, 'email send failed');
        if (failed / sends.length > cfg.max_fail_share)
          throw new PlatformError(
            'email_failures',
            `${failed} of ${sends.length} sends failed; stopped after ${sent} sent`,
          );
        continue;
      }
      sent++;
      await ctx.db.query(
        `insert into email_sends (business_id, publish_action_id, email_hash, sent_at) values ($1, $2, $3, $4)`,
        [ctx.business.id, ctx.actionId, s.r.email_hash, ctx.deps.clock()],
      );
    }
    return { sent, failed, recipients: sends.length };
  },
  summary: (ctx) => `email to segments ${segmentNames(ctx).join(', ')}`,
});
