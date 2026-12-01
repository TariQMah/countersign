import type { ActionType, TiersConfig, Visibility } from '../config/schemas.js';

export type Tier = 0 | 1 | 2;

/** The tier rule. Computed by code, never chosen by a model. */
export function computeTier(
  tiers: TiersConfig,
  input: {
    actionTypes: readonly string[];
    visibility: Visibility;
    reversible: boolean;
    costMusd: number;
  },
): Tier {
  const acts = input.actionTypes as ActionType[];
  if (acts.some((a) => tiers.always_owner.includes(a)) || input.reversible === false) return 2;
  if (
    input.visibility === 'customer' ||
    input.visibility === 'public' ||
    acts.some((a) => tiers.tier1_actions.includes(a)) ||
    input.costMusd > tiers.tier0_max_musd
  )
    return 1;
  return 0;
}
