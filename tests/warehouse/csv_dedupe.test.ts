import { describe, expect, it } from 'vitest';
import { dedupe } from '../../warehouse/utilities/csv_dedupe/run.js';

describe('utility csv_dedupe', () => {
  it('removes duplicate rows, by chosen columns or whole rows', () => {
    expect(dedupe({ rows: [{ a: 1 }, { a: 1 }, { a: 2 }] })).toEqual({
      rows: [{ a: 1 }, { a: 2 }],
      removed: 1,
    });
    expect(
      dedupe({
        rows: [
          { id: 1, n: 'x' },
          { id: 1, n: 'y' },
        ],
        keys: ['id'],
      }).rows,
    ).toEqual([{ id: 1, n: 'x' }]);
    expect(
      dedupe({
        rows: [
          { b: 2, a: 1 },
          { a: 1, b: 2 },
        ],
      }).removed,
    ).toBe(1);
  });
});
