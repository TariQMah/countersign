import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addEvalTask,
  evalsImport,
  evalsList,
  evalsTag,
  EVAL_LIMIT,
} from '../../src/audit/evals.js';
import { getBusiness } from '../../src/db/entities.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('eval sets', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps();
  });
  afterEach(async () => d.testDb.drop());

  it('imports the eval task format as hand_labelled, lists and tags', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'evals-')), 'tasks.jsonl');
    writeFileSync(
      f,
      [
        {
          id: 'a',
          ticket_type: 'reddit_scan',
          call: 'score',
          vars: { thread_text: 'x' },
          expected: { fit: 4 },
          compare_keys: ['fit'],
        },
        {
          id: 'b',
          ticket_type: 'reddit_scan',
          call: 'score',
          vars: { thread_text: 'y' },
          tags: ['edge'],
        },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n'),
    );
    expect(await evalsImport(d, { business: 'demo', file: f })).toEqual({ imported: 2 });
    const list = await evalsList(d, { business: 'demo', ticketType: 'reddit_scan' });
    expect(list.map((x) => [x.call, x.tags, x.source])).toEqual([
      ['score', [], 'hand_labelled'],
      ['score', ['edge'], 'hand_labelled'],
    ]);
    expect((await evalsTag(d, list[0].id, 'safety')).tags).toEqual(['safety']);
    expect((await evalsTag(d, list[0].id, 'safety')).tags).toEqual(['safety']);
  });

  it(`keeps at most ${EVAL_LIMIT}: the oldest that is not hand_labelled and not safety goes first`, async () => {
    const b = await getBusiness(d.db, 'demo');
    const add = (source: 'hand_labelled' | 'shadow' | 'audited', tags: string[] = []) =>
      addEvalTask(d.db, {
        business_id: b.id,
        ticket_type: 'reddit_draft',
        input: { call: 'draft', vars: {} },
        expected: null,
        tags,
        source,
      });
    const keep1 = await add('hand_labelled');
    const keep2 = await add('shadow', ['safety']);
    const goes = await add('shadow');
    await d.db.query(`update eval_tasks set created_at = now() - interval '1 day'`);
    for (let i = 0; i < EVAL_LIMIT - 3; i++) await add('audited');
    expect((await d.db.query('select count(*)::int as n from eval_tasks')).rows[0].n).toBe(
      EVAL_LIMIT,
    );
    await add('audited');
    const ids = (await d.db.query('select id from eval_tasks')).rows.map((r) => r.id);
    expect(ids).toHaveLength(EVAL_LIMIT);
    expect(ids).toContain(keep1);
    expect(ids).toContain(keep2);
    expect(ids).not.toContain(goes);
  });
});
