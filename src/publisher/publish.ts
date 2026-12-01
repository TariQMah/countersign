import type { ActionType, TicketTypeConfig } from '../config/schemas.js';
import type { Queryable } from '../db/pool.js';
import { PlatformError } from '../errors.js';
import { computeTier } from '../harness/tier.js';
import { setTicketStatus } from '../harness/tickets.js';
import { log } from '../log.js';
import { insertNotification } from '../notifier/notify.js';
import { getArtifact, type ArtifactRow } from '../review/artifacts.js';
import { missingLevels } from '../review/required.js';
import { insertReview } from '../review/reviews.js';
import './handlers/all.js';
import { HANDLERS } from './registry.js';
import type {
  HandlerContext,
  PublishRequest,
  PublishResult,
  PublisherDeps,
  PublishStatus,
} from './types.js';

const SYSTEM_ACTIONS: ActionType[] = ['ad_campaign_pause'];

interface ActionRow {
  id: string;
  status: PublishStatus;
  reason: string | null;
  approval_id: string | null;
  tier: number;
  business_id: string;
  ticket_id: string | null;
  artifact_id: string | null;
  action_type: ActionType;
  actor: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
}

const result = (r: Pick<ActionRow, 'status' | 'reason' | 'approval_id'>): PublishResult => ({
  status: r.status,
  reason: r.reason,
  approval_id: r.approval_id,
});

/** The trust mode of a business and action type (the tiers.yaml default when no row exists). */
export async function trustMode(
  deps: PublisherDeps,
  db: Queryable,
  businessId: string,
  action: ActionType,
) {
  const r = await db.query(
    'select mode from action_trust where business_id = $1 and action_type = $2',
    [businessId, action],
  );
  if (r.rows[0]) return r.rows[0].mode as 'ask_first' | 'act_then_report';
  return deps.config.tiers().start_act_then_report.includes(action)
    ? 'act_then_report'
    : 'ask_first';
}

/** Opening an incident (by anyone) sets the trust mode to ask_first with clean_approvals 0. */
export async function openIncident(
  db: Queryable,
  i: { businessId: string; actionType: string; description: string; openedBy: string },
): Promise<string> {
  const r = await db.query(
    `insert into incidents (business_id, action_type, description, opened_by) values ($1, $2, $3, $4) returning id`,
    [i.businessId, i.actionType, i.description, i.openedBy],
  );
  await db.query(
    `insert into action_trust (business_id, action_type, mode, clean_approvals) values ($1, $2, 'ask_first', 0)
     on conflict (business_id, action_type) do update set mode = 'ask_first', clean_approvals = 0`,
    [i.businessId, i.actionType],
  );
  await insertNotification(db, {
    businessId: i.businessId,
    kind: 'incident',
    body: `Incident ${r.rows[0].id.slice(0, 8)} on ${i.actionType}: ${i.description}. Frozen until resolved.`,
  });
  return r.rows[0].id;
}

/** The ticket type config of a ticket, via ticket_meta; null when unknown. */
async function ticketTypeOf(
  deps: PublisherDeps,
  db: Queryable,
  ticketId: string | null,
  businessSlug: string,
): Promise<TicketTypeConfig | null> {
  if (!ticketId) return null;
  const m = await db.query('select ticket_type from ticket_meta where ticket_id = $1', [ticketId]);
  if (!m.rows[0]) return null;
  return deps.config.ticketType(businessSlug, m.rows[0].ticket_type)?.config ?? null;
}

/** Steps 8 and the after-effects: run the handler, store executed or failed, close the ticket. */
async function execute(
  deps: PublisherDeps,
  ctx: HandlerContext,
  row: ActionRow,
): Promise<PublishResult> {
  const handler = HANDLERS[row.action_type]!;
  try {
    await handler.execute(ctx);
  } catch (e) {
    const reason = (e as Error).message.slice(0, 1000);
    await deps.db.query(`update publish_actions set status = 'failed', reason = $2 where id = $1`, [
      row.id,
      reason,
    ]);
    await openIncident(deps.db, {
      businessId: row.business_id,
      actionType: row.action_type,
      description: `${row.action_type} failed: ${reason}`,
      openedBy: 'system',
    });
    log.warn({ action: row.action_type, key: row.idempotency_key }, 'publish action failed');
    return { status: 'failed', reason, approval_id: row.approval_id };
  }
  await deps.db.query(
    `update publish_actions set status = 'executed', reason = null, executed_at = $2 where id = $1`,
    [row.id, deps.clock()],
  );
  if (row.ticket_id) {
    await setTicketStatus(deps.db, deps.cp, deps.clock, row.ticket_id, 'done');
    await deps.cp.addComment(
      row.ticket_id,
      'system',
      `Published: ${row.action_type} executed (${row.idempotency_key}).`,
    );
  }
  return { status: 'executed', reason: null, approval_id: row.approval_id };
}

async function loadBusiness(deps: PublisherDeps, slug: string) {
  const b = await deps.db.query(
    'select id, slug, name, stop_review_open, ad_budget_monthly_musd from businesses where slug = $1',
    [slug],
  );
  if (!b.rows[0]) throw new PlatformError('unknown_business', `no business ${slug}`);
  return b.rows[0] as HandlerContext['business'];
}

function contextFor(
  deps: PublisherDeps,
  req: PublishRequest,
  business: HandlerContext['business'],
  artifact: ArtifactRow | null,
  actionId: string,
): HandlerContext {
  return { deps, db: deps.db, req, business, artifact, actionId, publish: (r) => publish(deps, r) };
}

/** POST /v1/publish: the gate's steps, in order. Every outcome is stored in the publish_actions row. */
export async function publish(deps: PublisherDeps, req: PublishRequest): Promise<PublishResult> {
  const { db } = deps;
  // 1. Idempotency.
  const prior = await db.query<ActionRow>(
    'select * from publish_actions where idempotency_key = $1',
    [req.idempotency_key],
  );
  if (prior.rows[0]) return result(prior.rows[0]);

  const business = await loadBusiness(deps, req.business);
  const artifact = req.artifact_id ? await getArtifact(db, req.artifact_id) : null;
  const tiers = deps.config.tiers();
  const type = await ticketTypeOf(
    deps,
    db,
    req.ticket_id ?? artifact?.ticket_id ?? null,
    business.slug,
  );
  const requestType = req.ticket_id
    ? await ticketTypeOf(deps, db, req.ticket_id, business.slug)
    : null;
  const visibility = requestType?.visibility ?? 'internal';
  let tier = computeTier(tiers, {
    actionTypes: [req.action_type],
    visibility,
    reversible: req.reversible,
    costMusd: 0,
  });

  const inserted = await db.query<ActionRow>(
    `insert into publish_actions (idempotency_key, business_id, actor, ticket_id, action_type, tier, artifact_id, payload, status, reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'refused', 'in_progress')
     on conflict (idempotency_key) do nothing returning *`,
    [
      req.idempotency_key,
      business.id,
      req.actor,
      req.ticket_id ?? null,
      req.action_type,
      tier,
      req.artifact_id ?? null,
      JSON.stringify(req.payload ?? {}),
    ],
  );
  if (!inserted.rows[0]) {
    const again = await db.query<ActionRow>(
      'select * from publish_actions where idempotency_key = $1',
      [req.idempotency_key],
    );
    return result(again.rows[0]);
  }
  const row = inserted.rows[0];
  const finish = async (
    status: PublishStatus,
    reason: string | null,
    extra: { approvalId?: string } = {},
  ) => {
    await db.query(
      `update publish_actions set status = $2, reason = $3, tier = $4, approval_id = $5 where id = $1`,
      [row.id, status, reason, tier, extra.approvalId ?? null],
    );
    return { status, reason, approval_id: extra.approvalId ?? null };
  };

  // 2. Handler.
  const handler = HANDLERS[req.action_type];
  if (!handler) return finish('refused', 'not_implemented');
  const isSystem = req.actor === 'system';
  if (isSystem && !SYSTEM_ACTIONS.includes(req.action_type))
    return finish('refused', 'system_not_allowed');

  // 3. Frozen by an unresolved incident.
  if (!isSystem) {
    const inc = await db.query(
      'select 1 from incidents where business_id = $1 and action_type = $2 and resolved_at is null limit 1',
      [business.id, req.action_type],
    );
    if (inc.rows.length) return finish('refused', 'frozen');
  }

  // 4. Read before acting.
  if (!isSystem && req.ticket_id) {
    const comments = await deps.cp.listComments(req.ticket_id);
    const newest = comments.length ? comments[comments.length - 1].id : '';
    const read = await db.query(
      'select last_read_message_id from message_reads where ticket_id = $1 and actor = $2',
      [req.ticket_id, req.actor],
    );
    if (newest !== (read.rows[0]?.last_read_message_id ?? ''))
      return finish('refused', 'unread_messages');
  }

  // 5. Handler pre-checks.
  const ctx = contextFor(deps, req, business, artifact, row.id);
  const pre = await handler.preChecks(ctx);
  if (pre.refuse) return finish('refused', pre.refuse);

  // 6. Tier and review records.
  tier = computeTier(tiers, {
    actionTypes: [req.action_type, ...(pre.addActionTypes ?? [])],
    visibility,
    reversible: req.reversible,
    costMusd: 0,
  });
  if (artifact && !isSystem) {
    const t = type ?? {
      visibility: 'internal' as const,
      kind: 'workflow' as const,
      human_posts: false,
      checks: [],
    };
    const missing = await missingLevels(db, artifact, t, tier);
    if (missing.length) return finish('refused', `missing_reviews:${missing.join(',')}`);
  }

  // 7. Owner approval.
  const mode = await trustMode(deps, db, business.id, req.action_type);
  if (!isSystem && (tier === 2 || pre.needsOwner || mode === 'ask_first')) {
    const summary = (artifact?.summary ?? handler.summary?.(ctx) ?? req.action_type).slice(0, 300);
    const appr = await db.query(
      `insert into approvals (business_id, subject_kind, subject_id, summary, status) values ($1, 'publish_action', $2, $3, 'pending') returning id`,
      [business.id, row.id, summary],
    );
    const approvalId: string = appr.rows[0].id;
    const r = await finish(
      'awaiting_owner',
      pre.needsOwner ? 'needs_owner' : tier === 2 ? 'tier2' : 'ask_first',
      { approvalId },
    );
    await insertNotification(db, {
      businessId: business.id,
      kind: 'approval',
      body: `APPROVAL ${approvalId.slice(0, 8)} ${req.action_type}: ${summary}`,
    });
    return r;
  }

  // 8. Execute.
  await finish('refused', 'in_progress');
  return execute(deps, ctx, { ...row, tier });
}

/** POST /v1/approvals/<id>/decide for a publish request. */
export async function decidePublish(
  deps: PublisherDeps,
  approval: { id: string; subject_id: string; business_id: string },
  decision: 'approved' | 'denied',
): Promise<PublishResult> {
  const { db } = deps;
  const r = await db.query<ActionRow>('select * from publish_actions where id = $1', [
    approval.subject_id,
  ]);
  const row = r.rows[0];
  if (!row) throw new PlatformError('not_found', 'the publish request of this approval is gone');
  const needsOwner = row.reason === 'needs_owner';
  await db.query(`update approvals set status = $2, decided_at = $3 where id = $1`, [
    approval.id,
    decision,
    deps.clock(),
  ]);
  if (decision === 'denied') {
    await db.query(
      `update publish_actions set status = 'refused', reason = 'denied_by_owner' where id = $1`,
      [row.id],
    );
    if (row.ticket_id) {
      await setTicketStatus(db, deps.cp, deps.clock, row.ticket_id, 'awaiting_owner');
      await deps.cp.addComment(row.ticket_id, 'system', 'DENIED by owner');
    }
    return { status: 'refused', reason: 'denied_by_owner', approval_id: approval.id };
  }
  const business = await db.query('select slug from businesses where id = $1', [row.business_id]);
  const req: PublishRequest = {
    idempotency_key: row.idempotency_key,
    business: business.rows[0].slug,
    actor: row.actor,
    ticket_id: row.ticket_id,
    action_type: row.action_type,
    artifact_id: row.artifact_id,
    reversible: true,
    payload: row.payload,
  };
  const biz = await loadBusiness(deps, req.business);
  const artifact = row.artifact_id ? await getArtifact(db, row.artifact_id) : null;
  const res = await execute(deps, contextFor(deps, req, biz, artifact, row.id), row);
  if (artifact)
    await insertReview(db, {
      artifact,
      level: 'L4',
      reviewer: 'human',
      verdict: 'pass',
      reasons: ['approved by owner'],
    });
  if (res.status === 'executed' && row.tier < 2 && !needsOwner) {
    const earn = deps.config.tiers().clean_approvals_to_earn;
    await db.query(
      `insert into action_trust (business_id, action_type, mode, clean_approvals) values ($1, $2, 'ask_first', 1)
       on conflict (business_id, action_type) do update set clean_approvals = action_trust.clean_approvals + 1`,
      [row.business_id, row.action_type],
    );
    await db.query(
      `update action_trust set mode = 'act_then_report' where business_id = $1 and action_type = $2 and clean_approvals >= $3`,
      [row.business_id, row.action_type, earn],
    );
  }
  return res;
}
