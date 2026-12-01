import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACTION_TYPES } from '../config/schemas.js';
import type { Queryable } from '../db/pool.js';
import { errorCode, PlatformError } from '../errors.js';
import { log } from '../log.js';
import { decidePublish, publish } from './publish.js';
import type { PublisherDeps } from './types.js';

const publishSchema = z.object({
  idempotency_key: z.string().min(1),
  business: z.string().min(1),
  actor: z.string().min(1),
  ticket_id: z.string().nullish(),
  action_type: z.enum(ACTION_TYPES),
  artifact_id: z.string().uuid().nullish(),
  reversible: z.boolean(),
  payload: z.record(z.string(), z.unknown()).default({}),
});

export interface ApprovalRow {
  id: string;
  business_id: string;
  subject_kind: 'publish_action' | 'proposal';
  subject_id: string;
  summary: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
}

/** Deciders by subject kind; proposals register theirs. */
export const DECIDERS: Record<
  string,
  (deps: PublisherDeps, approval: ApprovalRow, decision: 'approved' | 'denied') => Promise<unknown>
> = {
  publish_action: (deps, a, d) => decidePublish(deps, a, d),
  // a tier-2 proposal is approved or rejected; nothing is executed.
  proposal: async (deps, a, d) => {
    const { decideProposal } = await import('../chief/proposals.js');
    return decideProposal(deps as unknown as Parameters<typeof decideProposal>[0], a, d);
  },
};

/** POST /v1/approvals/<id>/decide. */
export async function decideApproval(
  deps: PublisherDeps,
  id: string,
  decision: 'approved' | 'denied',
) {
  const r = await (deps.db as Queryable).query<ApprovalRow>(
    'select * from approvals where id = $1',
    [id],
  );
  const a = r.rows[0];
  if (!a) throw new PlatformError('not_found', `no approval ${id}`);
  if (a.status !== 'pending')
    throw new PlatformError('not_pending', `approval ${id} is ${a.status}`);
  const decider = DECIDERS[a.subject_kind];
  if (!decider) throw new PlatformError('not_implemented', `no decider for ${a.subject_kind}`);
  return { approval_id: id, decision, result: await decider(deps, a, decision) };
}

/** The publisher service: POST /v1/publish and POST /v1/approvals/<id>/decide. */
export function buildPublisher(
  deps: PublisherDeps,
  extend?: (app: FastifyInstance) => void,
): FastifyInstance {
  const app = Fastify({ logger: false });
  app.get('/healthz', async () => ({ ok: true }));
  app.post('/v1/publish', async (request, reply) => {
    const parsed = publishSchema.safeParse(request.body);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      return reply
        .code(400)
        .send({ error: 'bad_request', detail: `${i.path.join('.')}: ${i.message}` });
    }
    try {
      return await publish(deps, parsed.data);
    } catch (e) {
      log.error({ err: (e as Error).message }, 'publish error');
      return reply
        .code(errorCode(e) === 'internal_error' ? 500 : 422)
        .send({ error: errorCode(e), detail: (e as Error).message });
    }
  });
  app.post<{ Params: { id: string } }>('/v1/approvals/:id/decide', async (request, reply) => {
    const body = z.object({ decision: z.enum(['approved', 'denied']) }).safeParse(request.body);
    if (!body.success)
      return reply
        .code(400)
        .send({ error: 'bad_request', detail: 'decision must be approved or denied' });
    try {
      return await decideApproval(deps, request.params.id, body.data.decision);
    } catch (e) {
      const code = errorCode(e);
      return reply
        .code(code === 'not_found' ? 404 : code === 'internal_error' ? 500 : 422)
        .send({ error: code, detail: (e as Error).message });
    }
  });
  // the hourly ads job syncs stats here, where the ad platform credentials live.
  app.post('/v1/ads/sync', async (request, reply) => {
    const body = z.object({ business: z.string().min(1) }).safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ error: 'bad_request', detail: 'business is required' });
    try {
      const { adsSync } = await import('./ads/sync.js');
      return await adsSync(deps, body.data.business);
    } catch (e) {
      const code = errorCode(e);
      return reply
        .code(code === 'internal_error' ? 500 : 422)
        .send({ error: code, detail: (e as Error).message });
    }
  });
  extend?.(app);
  return app;
}
