import { describe, expect, it } from 'vitest';
import { Config } from '../../src/config/loader.js';
import { callCost, inPeak } from '../../src/llmproxy/cost.js';

const m = new Config().catalog().models;
const at = new Date('2026-12-02T12:00:00Z');

describe('call cost', () => {
  it('gpt-6.1-terra in 1,000, cached 0, out 500', () => {
    expect(callCost(m['gpt-6.1-terra'], { in: 1000, cached: 0, out: 500, reasoning: 0 }, at)).toBe(
      3500,
    );
  });
  it('haiku-5.5 in 120,000, out 1,000 uses long-prompt prices', () => {
    expect(callCost(m['haiku-5.5'], { in: 120000, cached: 0, out: 1000, reasoning: 0 }, at)).toBe(
      62500,
    );
  });
  it('deepseek-v4.1-flash at peak (Tuesday 02:00) and off-peak (05:00)', () => {
    const u = { in: 10000, cached: 0, out: 1000, reasoning: 0 };
    expect(callCost(m['deepseek-v4.1-flash'], u, new Date('2026-12-01T02:00:00Z'))).toBe(4200);
    expect(callCost(m['deepseek-v4.1-flash'], u, new Date('2026-12-01T05:00:00Z'))).toBe(2100);
  });
  it('gpt-6.1-terra in 0, cached 10,000, out 0', () => {
    expect(callCost(m['gpt-6.1-terra'], { in: 0, cached: 10000, out: 0, reasoning: 0 }, at)).toBe(
      500,
    );
  });
  it('reasoning tokens are charged at the output price, and each kind rounds up', () => {
    expect(callCost(m['gpt-6.1-terra'], { in: 1, cached: 0, out: 0, reasoning: 1 }, at)).toBe(
      1 + 5,
    );
  });
  it('a peak window includes its start minute and excludes its end minute; weekends are off-peak', () => {
    const d = m['deepseek-v4.1-flash'];
    expect(inPeak(d, new Date('2026-12-01T01:00:00Z'))).toBe(true);
    expect(inPeak(d, new Date('2026-12-01T04:00:00Z'))).toBe(false);
    expect(inPeak(d, new Date('2026-12-01T09:59:00Z'))).toBe(true);
    expect(inPeak(d, new Date('2026-12-05T02:00:00Z'))).toBe(false);
  });
});
