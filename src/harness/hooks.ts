import type { Deps } from '../cli/deps.js';
import type { OffPeakCheck, RunContext } from './run.js';

/**
 * Hooks that later milestones attach to the lifecycle (read receipts, measured context,
 * off-peak). Kept apart from run.ts so modules that run.ts loads can set them.
 */
export interface LifecycleHooks {
  afterComments?: (rc: Omit<RunContext, 'context'>) => Promise<void>;
  measured?: (deps: Deps, businessId: string) => Promise<string[]>;
  offPeak?: OffPeakCheck;
}
export const hooks: LifecycleHooks = {};
