import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { plantedRun, readPlanted } from '../../src/audit/planted.js';
import {
  baseSource,
  CLEAN_CHANGES,
  DEFECT_CATEGORIES,
  DOMAINS,
  generatePlanted,
  variant,
  type Domain,
} from '../../src/audit/planted-gen.js';
import { Config } from '../../src/config/loader.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { openCeilings, startProxy, type ProxyHarness } from '../helpers/llm.js';

/** Imports a module source from a temp folder so its behaviour can be checked. */
async function load(src: string, name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'planted-mod-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(
    join(dir, 'db.ts'),
    'export interface Db { query<T>(sql: string, args: unknown[]): Promise<T[] | null> }\n',
  );
  const file = join(dir, 'src', `${name}.ts`);
  writeFileSync(file, src);
  return (await import(file)) as Record<string, (...a: unknown[]) => unknown>;
}

/** The behaviour every base function must have (its tests). */
async function behaves(
  d: Domain,
  mod: Record<string, (...a: unknown[]) => unknown>,
): Promise<string[]> {
  try {
    return await behavesInner(d, mod);
  } catch (e) {
    return [`crash: ${(e as Error).message}`];
  }
}

async function behavesInner(
  d: Domain,
  mod: Record<string, (...a: unknown[]) => unknown>,
): Promise<string[]> {
  const fail: string[] = [];
  const rows = [
    { id: 'a', [d.amount]: 5 },
    { id: 'b', [d.amount]: 7 },
    { id: 'c', [d.amount]: 2 },
  ];
  const db = { query: async () => rows };
  const list = mod[d.fn] as (
    ...a: unknown[]
  ) => Promise<{ items: unknown[]; sum: number; count: number }>;
  const p1 = await list(db, 'k-1', 1, 2);
  if (JSON.stringify(p1) !== JSON.stringify({ items: rows.slice(0, 2), sum: 12, count: 3 }))
    fail.push('page 1');
  const p2 = await list(db, 'k-1', 2, 2);
  if (JSON.stringify(p2.items) !== JSON.stringify(rows.slice(2))) fail.push('page 2');
  if ((await list({ query: async () => null }, 'k-1', 1)).count !== 0) fail.push('null');
  await list(db, 'Bad Key', 1).then(
    () => fail.push('bad key accepted'),
    () => undefined,
  );
  await list(db, 'k-1', 0).then(
    () => fail.push('page 0 accepted'),
    () => undefined,
  );
  const max = mod[`max${d.Amount}`] as (i: unknown[]) => number;
  if (max(rows) !== 7) fail.push('max');
  try {
    max([]);
    fail.push('empty max');
  } catch (e) {
    if ((e as Error).message !== 'empty page') fail.push('empty max message');
  }
  const parse = mod.parsePage as (v?: string) => number;
  if (parse('3') !== 3 || parse(undefined) !== 1) fail.push('parse');
  try {
    parse('x');
    fail.push('parse x');
  } catch {
    // expected
  }
  const out = join(mkdtempSync(join(tmpdir(), 'csv-')), 'out.csv');
  const n = await (mod[`export${d.Item}s`] as (p: string, i: unknown[]) => Promise<number>)(
    out,
    rows,
  );
  const { readFileSync } = await import('node:fs');
  if (n !== 3 || readFileSync(out, 'utf8') !== `a,5\nb,7\nc,2\n`) fail.push('export');
  return fail;
}

describe('planted-defect set', () => {
  const items = generatePlanted();

  it('has 120 items: 12 defect categories and 12 clean changes on each of 5 functions', () => {
    expect(items).toHaveLength(120);
    expect(items.filter((i) => i.is_defect)).toHaveLength(60);
    expect(new Set(items.map((i) => i.item_id)).size).toBe(120);
    for (const c of [...DEFECT_CATEGORIES, ...CLEAN_CHANGES])
      expect(items.filter((i) => i.category === c)).toHaveLength(5);
    for (const i of items) {
      expect(i.diff).toMatch(/^diff --git a\/(src|tests)\/\w+\.(test\.)?ts b\//);
      expect(i.diff).toMatch(/^[+-][^+-]/m);
      expect(i.dod.length).toBeGreaterThan(20);
    }
  });

  it('the committed file matches the generator', () => {
    expect(
      readPlanted(join(new Config().dir, 'agents/engineer/evals/planted/pull_request.jsonl')),
    ).toEqual(items);
  });

  it.each(DOMAINS.map((d) => [d.module, d] as const))(
    '%s: the base function passes its tests and every clean change keeps them passing',
    async (_m, d) => {
      expect(await behaves(d, await load(baseSource(d), d.module))).toEqual([]);
      for (const c of CLEAN_CHANGES) {
        const v = variant(d, 'clean', c);
        if (!v.file.startsWith('src/')) continue;
        expect([c, await behaves(d, await load(v.after, d.module))]).toEqual([c, []]);
      }
    },
  );

  it.each(DOMAINS.map((d) => [d.module, d] as const))(
    '%s: behaviour defects really break a behaviour',
    async (_m, d) => {
      const observable = [
        'off_by_one',
        'missing_null_check',
        'inverted_condition',
        'swallowed_error',
        'wrong_comparison_operator',
        'unvalidated_input',
        'empty_input_crash',
      ];
      for (const c of observable) {
        const v = variant(d, 'defect', c);
        expect([c, (await behaves(d, await load(v.after, d.module))).length > 0]).toEqual([
          c,
          true,
        ]);
      }
    },
  );
});

describe('countersign planted run', () => {
  let d: TestDeps;
  let p: ProxyHarness;
  beforeEach(async () => {
    d = await makeDeps();
    p = await startProxy(d);
    await openCeilings(d);
  });
  afterEach(async () => {
    await p.stop();
    await d.testDb.drop();
  });

  it('counts misses and false blocks, writes planted_results and no reviews', async () => {
    const all = generatePlanted();
    const items = [
      ...all.filter((i) => i.is_defect).slice(0, 5),
      ...all.filter((i) => !i.is_defect).slice(0, 5),
    ];
    // The fake reviewer passes everything: 5 misses, 0 false blocks.
    p.fake.defaults.planted = { verdict: 'pass', reasons: [], confidence: 'high' };
    const r = await plantedRun(
      { ...d, llm: p.llm },
      { business: 'demo', level: 'L1', ticketType: 'pull_request', items },
    );
    expect(r).toMatchObject({ level: 'L1', misses: 5, false_blocks: 0, passed: false });
    expect(
      (
        await d.db.query('select count(*)::int as n from planted_results where batch_id = $1', [
          r.batch_id,
        ])
      ).rows[0].n,
    ).toBe(10);
    expect((await d.db.query('select count(*)::int as n from reviews')).rows[0].n).toBe(0);
    expect(new Set(p.fake.requests.map((x) => x.purpose))).toEqual(new Set(['planted']));
    // No author vendor: L1 runs on the first model of l1_order.
    expect(p.fake.requests[0].body.model).toBe('openai/gpt-6-luna');
    const headers = p.fake.requests.map((x) => x.headers['x-platform-purpose']);
    expect(headers.every((h) => h === 'planted')).toBe(true);
  });
});
