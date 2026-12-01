import { z } from 'zod';
import type { Deps } from '../cli/deps.js';
import { AGENTS } from '../config/loader.js';
import { ACTION_TYPES, VISIBILITIES } from '../config/schemas.js';
import { getBusiness, resolveId } from '../db/entities.js';
import type { Queryable } from '../db/pool.js';
import { PlatformError } from '../errors.js';
import { llmClient, type LlmClient } from '../llmproxy/client.js';
import { insertNotification } from '../notifier/notify.js';
import { saveArtifact } from '../review/artifacts.js';
import { runPremortem } from '../review/reviewer.js';
import { registerJob } from '../scheduler/jobs.js';
import { id8, premortemText, proposalTier, usdToMusd } from './instruction.js';

/** The fields of an owner instruction (step 1), except claims, ticket_type and repo. */
export const proposalFileSchema = z
  .object({
    title: z.string().min(1).max(100),
    impact: z.string().max(300),
    cost_usd: z.number().min(0),
    recurring: z.boolean(),
    reversible: z.boolean(),
    visibility: z.enum(VISIBILITIES),
    action_types: z.array(z.enum(ACTION_TYPES)),
    measure: z.string().max(200),
    undo: z.string().max(200),
    stop_rule: z.string().max(200),
  })
  .strict();
export type ProposalFile = z.infer<typeof proposalFileSchema>;

export interface ProposalDeps extends Deps {
  dataDir: string;
  llm?: LlmClient;
}

/** An approved proposal records a decision; it executes nothing by itself. */
export async function recordDecision(db: Queryable, proposalId: string): Promise<void> {
  await db.query(
    `insert into owner_decisions (proposal_id) values ($1) on conflict (proposal_id) do nothing`,
    [proposalId],
  );
}

/** countersign proposal create. */
export async function proposalCreate(
  deps: ProposalDeps,
  o: { business: string; actor: string; proposal: unknown },
) {
  if (!(AGENTS as readonly string[]).includes(o.actor))
    throw new PlatformError('bad_args', `--actor must be one of ${AGENTS.join(', ')}`);
  const parsed = proposalFileSchema.safeParse(o.proposal);
  if (!parsed.success)
    throw new PlatformError(
      'bad_proposal',
      parsed.error.issues.map((i) => `${i.path.join('.') || '(file)'}: ${i.message}`).join('; '),
    );
  const p = parsed.data;
  const b = await getBusiness(deps.db, o.business);
  const tier = proposalTier(deps.config.tiers(), p);
  const now = deps.clock();
  const days = deps.config.platform().proposal_expiry_days;
  const ins = await deps.db.query(
    `insert into proposals (business_id, actor, title, impact, cost_musd, recurring, reversible,
       visibility, action_types, measure, undo, stop_rule, tier, from_owner, status, expires_at,
       decided_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, false, $14, $15, $16)
     returning id`,
    [
      b.id,
      o.actor,
      p.title,
      p.impact,
      usdToMusd(p.cost_usd),
      p.recurring,
      p.reversible,
      p.visibility,
      p.action_types,
      p.measure,
      p.undo,
      p.stop_rule,
      tier,
      tier === 0 ? 'approved' : 'open',
      new Date(now.getTime() + days * 86_400_000),
      tier === 0 ? now : null,
    ],
  );
  const id: string = ins.rows[0].id;
  if (tier === 0) {
    await recordDecision(deps.db, id);
    return { proposal_id: id, tier, status: 'approved' };
  }

  const pm = await runPremortem(
    { db: deps.db, config: deps.config, clock: deps.clock, llm: deps.llm ?? llmClient() },
    b.slug,
    premortemText(p),
    { actor: o.actor },
  );
  if (pm) {
    const art = await saveArtifact(deps.db, deps.dataDir, {
      business: b,
      kind: 'report',
      content: JSON.stringify(pm, null, 2),
      summary: `Pre-mortem: ${p.title}`,
    });
    await deps.db.query('update proposals set review_artifact_id = $2 where id = $1', [id, art.id]);
  }
  if (tier === 1) {
    await deps.db.query(`update proposals set status = 'approved', decided_at = $2 where id = $1`, [
      id,
      now,
    ]);
    await recordDecision(deps.db, id);
    await insertNotification(deps.db, {
      businessId: b.id,
      kind: 'proposal',
      body: `APPROVED ${id8(id)}: ${p.title} (tier 1, proposed by ${o.actor})`,
    });
    return { proposal_id: id, tier, status: 'approved' };
  }
  const appr = await deps.db.query(
    `insert into approvals (business_id, subject_kind, subject_id, summary, status)
     values ($1, 'proposal', $2, $3, 'pending') returning id`,
    [b.id, id, `${o.actor} proposes: ${p.title}`.slice(0, 300)],
  );
  const approvalId: string = appr.rows[0].id;
  await insertNotification(deps.db, {
    businessId: b.id,
    kind: 'approval',
    body: `APPROVAL ${id8(approvalId)} proposal (tier 2) from ${o.actor}: ${p.title}`,
  });
  return { proposal_id: id, tier, status: 'open', approval_id: approvalId };
}

/** The approvals decider for subject_kind proposal: /approve → approved, /deny → rejected. */
export async function decideProposal(
  deps: Pick<Deps, 'db' | 'clock'>,
  approval: { id: string; subject_id: string },
  decision: 'approved' | 'denied',
) {
  const now = deps.clock();
  await deps.db.query(`update approvals set status = $2, decided_at = $3 where id = $1`, [
    approval.id,
    decision,
    now,
  ]);
  const status = decision === 'approved' ? 'approved' : 'rejected';
  const u = await deps.db.query(
    `update proposals set status = $2, decided_at = $3 where id = $1 and status = 'open' returning id`,
    [approval.subject_id, status, now],
  );
  if (!u.rows.length)
    throw new PlatformError('not_pending', `proposal ${id8(approval.subject_id)} is not open`);
  if (status === 'approved') await recordDecision(deps.db, approval.subject_id);
  return { proposal_id: approval.subject_id, status };
}

/** countersign decision outcome. */
export async function decisionOutcome(
  deps: Deps,
  idOrPrefix: string,
  o: { right: string; note: string },
) {
  if (!['chief', 'owner', 'neither'].includes(o.right))
    throw new PlatformError('bad_args', '--right must be chief, owner or neither');
  if (!o.note.trim()) throw new PlatformError('bad_args', '--note must not be empty');
  const id = await resolveId(deps.db, 'proposals', 'id', idOrPrefix);
  const r = await deps.db.query(
    `update owner_decisions set right_party = $2, outcome_note = $3, outcome_at = $4
      where proposal_id = $1 returning proposal_id, right_party, outcome_note, outcome_at`,
    [id, o.right, o.note.trim(), deps.clock()],
  );
  if (!r.rows[0]) throw new PlatformError('not_found', `proposal ${id8(id)} has no decision`);
  return r.rows[0];
}

/** countersign scoreboard. */
export async function scoreboard(deps: Deps, business: string) {
  const b = await getBusiness(deps.db, business);
  const r = await deps.db.query<{ right_party: string | null; n: number }>(
    `select d.right_party, count(*)::int as n from owner_decisions d
       join proposals p on p.id = d.proposal_id
      where p.business_id = $1 group by d.right_party`,
    [b.id],
  );
  const get = (k: string | null) => r.rows.find((x) => x.right_party === k)?.n ?? 0;
  return {
    business,
    chief: get('chief'),
    owner: get('owner'),
    neither: get('neither'),
    no_outcome_yet: get(null),
  };
}

// proposals:expire: daily 00:30 UTC.
registerJob('proposals:expire', {
  schedule: '30 0 * * *',
  async run(deps) {
    const r = await deps.db.query<{ id: string; business_id: string; title: string }>(
      `update proposals set status = 'expired', decided_at = $1
        where status = 'open' and expires_at < $1 returning id, business_id, title`,
      [deps.clock()],
    );
    for (const p of r.rows)
      await insertNotification(deps.db, {
        businessId: p.business_id,
        kind: 'proposal',
        body: `EXPIRED ${id8(p.id)}: ${p.title}`,
        dedupeKey: `proposal_expired:${p.id}`,
      });
    return { expired: r.rows.length };
  },
});
