import { readFileSync } from 'node:fs';
import { ACTION_TYPES } from '../../config/schemas.js';
import { getBusiness, resolveId } from '../../db/entities.js';
import { PlatformError } from '../../errors.js';
import { DEFAULT_DATA_DIR } from '../../harness/run.js';
import { openIncident } from '../../publisher/publish.js';
import { saveArtifact } from '../../review/artifacts.js';
import type { Deps } from '../deps.js';

/** countersign incident open: opened_by owner; sets the trust mode to ask_first with clean_approvals 0. */
export async function incidentOpen(
  deps: Deps,
  o: { business: string; action: string; description: string },
) {
  if (!(ACTION_TYPES as readonly string[]).includes(o.action))
    throw new PlatformError('bad_action', `unknown action type ${o.action}`);
  const b = await getBusiness(deps.db, o.business);
  const id = await openIncident(deps.db, {
    businessId: b.id,
    actionType: o.action,
    description: o.description,
    openedBy: 'owner',
  });
  return { incident_id: id, business: b.slug, action_type: o.action };
}

/** countersign incident resolve: saves the report as an artifact and sets report_artifact_id and resolved_at. */
export async function incidentResolve(
  deps: Deps & { dataDir?: string },
  idOrPrefix: string,
  reportFile?: string,
) {
  if (!reportFile)
    throw new PlatformError('report_required', 'incident resolve needs --report-file');
  const id = await resolveId(deps.db, 'incidents', 'id', idOrPrefix);
  const inc = (await deps.db.query('select * from incidents where id = $1', [id])).rows[0];
  if (inc.resolved_at)
    throw new PlatformError('already_resolved', `incident ${id} is already resolved`);
  const b = (
    await deps.db.query('select id, slug from businesses where id = $1', [inc.business_id])
  ).rows[0];
  const content = readFileSync(reportFile, 'utf8');
  const a = await saveArtifact(deps.db, deps.dataDir ?? DEFAULT_DATA_DIR, {
    business: b,
    kind: 'report',
    content,
    summary: `Incident ${id.slice(0, 8)} report: ${inc.description}`,
  });
  await deps.db.query(
    'update incidents set report_artifact_id = $2, resolved_at = $3 where id = $1',
    [id, a.id, deps.clock()],
  );
  return { incident_id: id, resolved: true, report_artifact_id: a.id };
}

/** countersign incident list: unresolved incidents. */
export async function incidentList(deps: Deps, business: string) {
  const b = await getBusiness(deps.db, business);
  const r = await deps.db.query(
    `select id, action_type, description, opened_by, created_at from incidents
     where business_id = $1 and resolved_at is null order by created_at`,
    [b.id],
  );
  return { business: b.slug, incidents: r.rows };
}
