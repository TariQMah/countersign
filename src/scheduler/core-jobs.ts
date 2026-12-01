import { escalate } from '../harness/records.js';
import { registerJob } from './jobs.js';

// runs:recover (the run recovery rule): a run still `running` with updated_at older than
// recover_stale_minutes is resumed, at most max_recoveries times; after that it fails and escalates.
// The scheduler holds no seat or git credentials, so it marks the run for resumption and
// the worker's dispatcher resumes it with `countersign run --resume <run_id>`.
registerJob('runs:recover', {
  schedule: '*/10 * * * *',
  async run(deps) {
    const p = deps.config.platform();
    const now = deps.clock();
    const stale = await deps.db.query(
      `select r.id, r.ticket_id, r.checkpoint, m.business_id from runs r left join ticket_meta m on m.ticket_id = r.ticket_id
       where r.status = 'running' and r.updated_at < $1 order by r.updated_at`,
      [new Date(now.getTime() - p.recover_stale_minutes * 60_000)],
    );
    const resumed: string[] = [];
    const failed: string[] = [];
    for (const r of stale.rows) {
      const recoveries = Number(r.checkpoint?.recoveries ?? 0);
      if (recoveries >= p.max_recoveries) {
        await deps.db.query(
          `update runs set status = 'failed', ended_at = $2, updated_at = $2 where id = $1`,
          [r.id, now],
        );
        if (r.business_id)
          await escalate(
            deps,
            { ticketId: r.ticket_id, businessId: r.business_id },
            `run ${r.id.slice(0, 8)} stalled and was recovered ${recoveries} times`,
          );
        failed.push(r.id);
        continue;
      }
      await deps.db.query(
        `update runs set checkpoint = checkpoint || $2::jsonb, updated_at = $3 where id = $1`,
        [r.id, JSON.stringify({ recoveries: recoveries + 1, resume_requested: true }), now],
      );
      resumed.push(r.id);
    }
    return { resumed, failed };
  },
});

// approvals:expire: pending approvals older than approval_expiry_days expire, and their publish
// requests are refused with reason expired.
registerJob('approvals:expire', {
  schedule: '0 * * * *',
  async run(deps) {
    const days = deps.config.platform().approval_expiry_days;
    const now = deps.clock();
    const r = await deps.db.query(
      `update approvals set status = 'expired', decided_at = $2 where status = 'pending' and created_at < $1
       returning id, subject_kind, subject_id`,
      [new Date(now.getTime() - days * 86_400_000), now],
    );
    for (const a of r.rows)
      if (a.subject_kind === 'publish_action')
        await deps.db.query(
          `update publish_actions set status = 'refused', reason = 'expired' where id = $1`,
          [a.subject_id],
        );
    return { expired: r.rows.length };
  },
});
