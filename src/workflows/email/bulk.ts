import { readFileSync } from 'node:fs';
import type { Deps } from '../../cli/deps.js';
import { getBusiness } from '../../db/entities.js';
import { PlatformError } from '../../errors.js';
import {
  FanoutProviderError,
  briefSchema,
  getSpawn,
  spawnContinue,
  spawnPilot,
  type FanoutDeps,
} from '../../fanout/index.js';
import { RunSignal } from '../../harness/escalation.js';
import { createPlatformTicket } from '../../harness/tickets.js';
import { hashEmail } from '../../ledger/ingest.js';
import { publisherClient } from '../../publisher/client.js';
import { getArtifact } from '../../review/artifacts.js';
import { registerWorkflow } from '../index.js';

export const EMAIL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['subject', 'body'],
  properties: {
    subject: { type: 'string', maxLength: 90 },
    body: { type: 'string', maxLength: 2000 },
  },
};

const briefFileSchema = briefSchema.pick({
  task: true,
  good_examples: true,
  bad_examples: true,
  rubric: true,
});

/** countersign email propose: a bulk_email ticket for growth. */
export async function emailPropose(
  deps: Deps,
  o: { business: string; segments: string; briefFile: string },
) {
  const segs = deps.config.segments(o.business);
  if (!segs) throw new PlatformError('not_configured', `no segments.yaml for ${o.business}`);
  const names = o.segments
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!names.length || new Set(names).size !== names.length)
    throw new PlatformError('bad_args', '--segments must name distinct segments');
  const unknown = names.filter((n) => !segs.segments[n]);
  if (unknown.length)
    throw new PlatformError('unknown_segment', `not in segments.yaml: ${unknown.join(', ')}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(o.briefFile, 'utf8'));
  } catch (e) {
    throw new PlatformError('bad_file', `cannot read ${o.briefFile}: ${(e as Error).message}`);
  }
  const b = briefFileSchema.strict().safeParse(raw);
  if (!b.success)
    throw new PlatformError(
      'bad_brief',
      `the brief is invalid: ${b.error.issues.map((i) => `${i.path.join('.') || '(brief)'}: ${i.message}`).join('; ')}`,
    );
  await getBusiness(deps.db, o.business);
  const t = await createPlatformTicket(deps.cp, {
    business: o.business,
    agent: 'growth',
    type: 'bulk_email',
    title: `Email to ${names.join(', ')}`,
    dod: `One reviewed email per segment (${names.join(', ')}), sent through the publisher`,
    params: { segments: names, brief: b.data },
  });
  return { ticket_id: t.id };
}

/** countersign email suppress: the hashed address only. */
export async function emailSuppress(
  deps: Deps,
  o: { business: string; email: string; reason: string },
) {
  if (!['bounce', 'complaint', 'manual'].includes(o.reason))
    throw new PlatformError('bad_args', '--reason must be bounce, complaint or manual');
  if (!o.email.includes('@')) throw new PlatformError('bad_args', '--email is not an address');
  const b = await getBusiness(deps.db, o.business);
  const hash = hashEmail(o.email);
  await deps.db.query(
    `insert into email_suppressions (business_id, email_hash, reason) values ($1, $2, $3)
     on conflict (business_id, email_hash) do update set reason = $3`,
    [b.id, hash, o.reason],
  );
  return { business: b.slug, email_hash: hash, reason: o.reason };
}

// bulk_email: one email per segment, never per recipient, so no personal data reaches a
// model.
registerWorkflow('bulk_email', async (ctx) => {
  const { deps, business, ticket, agent } = ctx.rc;
  const names = (ctx.params.segments as string[]) ?? [];
  const segs = deps.config.segments(business.slug);
  if (!segs || !names.length || names.some((n) => !segs.segments[n]))
    throw new RunSignal('escalate', 'the segments are not all in segments.yaml');
  const brief = {
    ...(ctx.params.brief as Record<string, unknown>),
    output_schema: EMAIL_OUTPUT_SCHEMA,
    checked_field: 'body',
  };
  const fdeps: FanoutDeps = {
    db: deps.db,
    config: deps.config,
    clock: deps.clock,
    llm: ctx.llm,
    dataDir: deps.dataDir,
  };
  // A requeued run continues the spawn run it started.
  const existing = (
    await deps.db.query<{ id: string }>(
      `select id from spawn_runs where ticket_id = $1 order by created_at desc limit 1`,
      [ticket.id],
    )
  ).rows[0];
  let phase;
  let spawnId: string;
  try {
    if (existing) {
      spawnId = existing.id;
      phase = await spawnContinue(fdeps, spawnId);
    } else {
      spawnId = await spawnPilot(
        fdeps,
        { id: ticket.id, business, agent: agent.slug, ticket_type: 'bulk_email' },
        ctx.rc.run.id,
        brief,
        names.map((n) => ({ item_key: n, input: { segment: n, definition: segs.segments[n] } })),
      );
      phase = await spawnContinue(fdeps, spawnId);
    }
  } catch (e) {
    if (e instanceof FanoutProviderError) throw new RunSignal('requeue', e.message);
    throw e;
  }
  if (phase !== 'accepted')
    throw new RunSignal('escalate', `the email batch was ${phase} by its review`);
  const s = await getSpawn(deps.db, spawnId);
  const batch = await getArtifact(deps.db, s.batch_artifact_id!);
  for (const level of ['L1', 'L3'] as const) {
    const r = await ctx.review(level, batch, { rubricType: 'bulk_email' });
    if (r.verdict !== 'pass')
      throw new RunSignal('escalate', `${level} failed the email batch: ${r.reasons.join('; ')}`);
  }
  const publisher = deps.publisher ?? publisherClient();
  const res = await ctx.once('publish', () =>
    publisher.publish({
      idempotency_key: `email:${batch.sha256}`,
      business: business.slug,
      actor: 'growth',
      ticket_id: ticket.id,
      action_type: 'email_send',
      artifact_id: batch.id,
      reversible: true,
      payload: { segments: names },
    }),
  );
  return {
    ticketStatus: res.status === 'awaiting_owner' ? 'awaiting_owner' : 'done',
    summary: `email batch for ${names.join(', ')}: ${res.status}${res.reason ? ` (${res.reason})` : ''}`,
  };
});
