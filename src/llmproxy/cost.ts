import type { CatalogModel } from '../config/schemas.js';

export interface Usage {
  in: number;
  cached: number;
  out: number;
  reasoning: number;
}

/** True when `at` falls in one of the model's peak windows (start minute included, end excluded). */
export function inPeak(model: CatalogModel, at: Date): boolean {
  if (!model.peak) return false;
  const day = ((at.getUTCDay() + 6) % 7) + 1; // 1 = Monday … 7 = Sunday
  if (!model.peak.days.includes(day)) return false;
  const minute = at.getUTCHours() * 60 + at.getUTCMinutes();
  return model.peak.windows_utc.some((w) => {
    const [a, b] = w.split('-').map((t) => {
      const [h, m] = t.split(':').map(Number);
      return h * 60 + m;
    });
    return a <= b ? minute >= a && minute < b : minute >= a || minute < b;
  });
}

/** Cost of one token kind: ceil(tokens * price / 1_000_000). Integers only. */
function kind(tokens: number, priceMusdPerMtok: number): number {
  const p = BigInt(tokens) * BigInt(priceMusdPerMtok);
  const q = p / 1_000_000n;
  return Number(p % 1_000_000n === 0n ? q : q + 1n);
}

/**
 * Uncached input at the input price, cached at the cached price, output and
 * reasoning at the output price; long-prompt prices for the whole call above the threshold;
 * times the peak multiplier inside a peak window.
 */
export function callCost(model: CatalogModel, u: Usage, at: Date): number {
  const long = model.long_prompt && u.in + u.cached > model.long_prompt.threshold_tokens;
  const price = long ? model.long_prompt! : model;
  let cost =
    kind(u.in, price.in) +
    kind(u.cached, price.cached) +
    kind(u.out, price.out) +
    kind(u.reasoning, price.out);
  if (model.peak && inPeak(model, at)) cost = Math.ceil(cost * model.peak.multiplier);
  return cost;
}
