import { describe, expect, it } from 'vitest';
import { Config } from '../../src/config/loader.js';
import { computeTier } from '../../src/harness/tier.js';

const tiers = new Config().tiers();
const t = (
  actionTypes: string[],
  visibility: 'internal' | 'customer' | 'public' = 'internal',
  reversible = true,
  costMusd = 0,
) => computeTier(tiers, { actionTypes, visibility, reversible, costMusd });

describe('tier rule', () => {
  it('tier 2 for always_owner actions or irreversible', () => {
    expect(t(['merge', 'schema_migration'])).toBe(2);
    expect(t([], 'internal', false)).toBe(2);
  });
  it('tier 1 for visible, tier1 actions or cost above the line', () => {
    expect(t([], 'public')).toBe(1);
    expect(t(['merge'])).toBe(1);
    expect(t([], 'internal', true, 20_000_001)).toBe(1);
  });
  it('tier 0 otherwise', () => {
    expect(t([], 'internal', true, 20_000_000)).toBe(0);
  });
});
