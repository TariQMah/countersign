import type { Config } from '../config/loader.js';
import type { ActionType } from '../config/schemas.js';
import type { ControlPlane } from '../controlplane/port.js';
import type { Clock } from '../db/clock.js';
import type { Db, Queryable } from '../db/pool.js';
import type { GitHost } from '../githost/port.js';
import type { ArtifactRow } from '../review/artifacts.js';

export type PublishStatus = 'refused' | 'awaiting_owner' | 'executed' | 'failed';

export interface PublishRequest {
  idempotency_key: string;
  business: string;
  actor: string;
  ticket_id?: string | null;
  action_type: ActionType;
  artifact_id?: string | null;
  reversible: boolean;
  payload: Record<string, unknown>;
}

export interface PublishResult {
  status: PublishStatus;
  reason: string | null;
  approval_id: string | null;
}

/** Everything the publisher service holds: the only credentials with outside effects. */
export interface PublisherDeps {
  db: Db;
  config: Config;
  clock: Clock;
  cp: ControlPlane;
  /** GitHost with GITHUB_TOKEN_PUBLISHER. */
  githost: GitHost;
  /** GITHUB_TOKEN_PUBLISHER for git over HTTPS (deploy checkouts). */
  gitToken?: string;
  dataDir: string;
  /** Extra handler dependencies added by later milestones (ads, email). */
  extras?: Record<string, unknown>;
}

export interface HandlerContext {
  deps: PublisherDeps;
  db: Queryable;
  req: PublishRequest;
  business: {
    id: string;
    slug: string;
    name: string;
    stop_review_open: boolean;
    ad_budget_monthly_musd: number;
  };
  artifact: ArtifactRow | null;
  /** The publish_actions row id. */
  actionId: string;
  /** Re-enter the publisher (merge creates a deploy request). */
  publish: (req: PublishRequest) => Promise<PublishResult>;
}

export interface PreCheckResult {
  refuse?: string;
  addActionTypes?: ActionType[];
  needsOwner?: boolean;
}

export interface Handler {
  preChecks(ctx: HandlerContext): Promise<PreCheckResult>;
  execute(ctx: HandlerContext): Promise<Record<string, unknown> | void>;
  /** A short summary for the approval notification when the request has no artifact. */
  summary?(ctx: HandlerContext): string;
}
