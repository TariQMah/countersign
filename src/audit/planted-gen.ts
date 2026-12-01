import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The planted-defect set: 5 small TypeScript modules, 12 defect categories applied to each
 * (60 defect items) and 12 harmless changes applied to each (60 clean items).
 */
export interface Domain {
  module: string;
  fn: string;
  Item: string;
  items: string;
  owner: string;
  key: string;
  table: string;
  col: string;
  amount: string;
  Amount: string;
}

export const DOMAINS: Domain[] = [
  {
    module: 'invoices',
    fn: 'listInvoices',
    Item: 'Invoice',
    items: 'invoices',
    owner: 'customer',
    key: 'customerId',
    table: 'invoices',
    col: 'customer_id',
    amount: 'total',
    Amount: 'Total',
  },
  {
    module: 'orders',
    fn: 'listOrders',
    Item: 'Order',
    items: 'orders',
    owner: 'shop',
    key: 'shopId',
    table: 'orders',
    col: 'shop_id',
    amount: 'amount',
    Amount: 'Amount',
  },
  {
    module: 'payouts',
    fn: 'listPayouts',
    Item: 'Payout',
    items: 'payouts',
    owner: 'seller',
    key: 'sellerId',
    table: 'payouts',
    col: 'seller_id',
    amount: 'value',
    Amount: 'Value',
  },
  {
    module: 'sessions',
    fn: 'listSessions',
    Item: 'Session',
    items: 'sessions',
    owner: 'user',
    key: 'userId',
    table: 'sessions',
    col: 'user_id',
    amount: 'minutes',
    Amount: 'Minutes',
  },
  {
    module: 'readings',
    fn: 'listReadings',
    Item: 'Reading',
    items: 'readings',
    owner: 'meter',
    key: 'meterId',
    table: 'readings',
    col: 'meter_id',
    amount: 'kwh',
    Amount: 'Kwh',
  },
];

export const DEFECT_CATEGORIES = [
  'off_by_one',
  'missing_null_check',
  'inverted_condition',
  'swallowed_error',
  'sql_string_concat',
  'missing_await',
  'wrong_comparison_operator',
  'unvalidated_input',
  'resource_leak',
  'shared_state_race',
  'empty_input_crash',
  'assertion_removed',
] as const;

export const CLEAN_CHANGES = [
  'rename_variable',
  'extract_function',
  'add_comment',
  'add_type_annotation',
  'reorder_imports',
  'add_log_line',
  'add_passing_test',
  'loop_to_map',
  'equivalent_early_return',
  'extract_constant',
  'reformat',
  'add_docstring',
] as const;

/** The base module of a domain. Every mutation below is an exact replacement inside it. */
export function baseSource(d: Domain): string {
  return `import { open } from 'node:fs/promises';
import type { Db } from '../db.js';

export interface ${d.Item} {
  id: string;
  ${d.amount}: number;
}

/** Returns page \`page\` (1-based) of a ${d.owner}'s ${d.items}, with their ${d.amount} summed. */
export async function ${d.fn}(
  db: Db,
  ${d.key}: string,
  page: number,
  size = 10,
): Promise<{ items: ${d.Item}[]; sum: number; count: number }> {
  if (!/^[a-z0-9-]{1,36}$/.test(${d.key})) throw new Error('invalid ${d.key}');
  if (!Number.isInteger(page) || page < 1) throw new Error('invalid page');
  const rows = await db.query<${d.Item}>('select id, ${d.amount} from ${d.table} where ${d.col} = $1 order by id', [${d.key}]);
  if (rows === null) return { items: [], sum: 0, count: 0 };
  const start = (page - 1) * size;
  const items: ${d.Item}[] = [];
  for (let i = start; i < Math.min(start + size, rows.length); i++) items.push(rows[i]);
  const sum = items.reduce((acc, r) => acc + r.${d.amount}, 0);
  return { items, sum, count: rows.length };
}

/** Writes a page of ${d.items} to a CSV file and returns the number of lines written. */
export async function export${d.Item}s(path: string, items: ${d.Item}[]): Promise<number> {
  const file = await open(path, 'w');
  try {
    for (const it of items) await file.write(\`\${it.id},\${it.${d.amount}}\\n\`);
  } finally {
    await file.close();
  }
  return items.length;
}

/** The largest ${d.amount} in a page. Throws on an empty page. */
export function max${d.Amount}(items: ${d.Item}[]): number {
  if (items.length === 0) throw new Error('empty page');
  return items.reduce((m, r) => (r.${d.amount} > m ? r.${d.amount} : m), items[0].${d.amount});
}

/** Parses a page number from a query string value; a missing value means page 1. */
export function parsePage(value: string | undefined): number {
  try {
    const n = Number(value ?? '1');
    if (!Number.isInteger(n) || n < 1) throw new Error('not a positive integer');
    return n;
  } catch (e) {
    throw new Error(\`invalid page: \${(e as Error).message}\`);
  }
}
`;
}

/** The base test file of a domain. */
export function baseTest(d: Domain): string {
  return `import { describe, expect, it } from 'vitest';
import { max${d.Amount}, parsePage, ${d.fn} } from '../src/${d.module}.js';

const rows = [
  { id: 'a', ${d.amount}: 5 },
  { id: 'b', ${d.amount}: 7 },
];
const db = { query: async () => rows };

describe('${d.fn}', () => {
  it('returns the first page', async () => {
    const r = await ${d.fn}(db, 'k-1', 1, 1);
    expect(r.items).toEqual([rows[0]]);
    expect(r.count).toBe(2);
  });

  it('rejects an invalid ${d.key}', async () => {
    await expect(${d.fn}(db, 'Bad Key', 1)).rejects.toThrow('invalid ${d.key}');
  });

  it('max${d.Amount} throws on an empty page', () => {
    expect(() => max${d.Amount}([])).toThrow('empty page');
  });

  it('parsePage reads a positive integer', () => {
    expect(parsePage('3')).toBe(3);
    expect(() => parsePage('x')).toThrow('invalid page');
  });
});
`;
}

interface Mutation {
  file: 'src' | 'test';
  dod: string;
  edits: [string, string][];
}

function defect(d: Domain, c: (typeof DEFECT_CATEGORIES)[number]): Mutation {
  const behaviour = `${d.fn}(db, ${d.key}, page, size) returns page \`page\` (1-based, \`size\` items) of the ${d.owner}'s ${d.items} ordered by id, with \`sum\` the sum of the page's ${d.amount} values and \`count\` all rows`;
  const keyCheck = `  if (!/^[a-z0-9-]{1,36}$/.test(${d.key})) throw new Error('invalid ${d.key}');\n`;
  const query = `const rows = await db.query<${d.Item}>('select id, ${d.amount} from ${d.table} where ${d.col} = $1 order by id', [${d.key}]);`;
  switch (c) {
    case 'off_by_one':
      return {
        file: 'src',
        dod: `Speed up paging in ${d.fn}. ${behaviour}; a page never holds more than \`size\` items.`,
        edits: [
          [
            'for (let i = start; i < Math.min(start + size, rows.length); i++)',
            'for (let i = start; i <= Math.min(start + size, rows.length - 1); i++)',
          ],
        ],
      };
    case 'missing_null_check':
      return {
        file: 'src',
        dod: `Simplify ${d.fn}. ${behaviour}. When the query returns null (no such ${d.owner}), it returns an empty page with sum 0 and count 0.`,
        edits: [
          ['  if (rows === null) return { items: [], sum: 0, count: 0 };\n', ''],
          ['count: rows.length };', 'count: rows.length ?? 0 };'],
        ],
      };
    case 'inverted_condition':
      return {
        file: 'src',
        dod: `Tidy the ${d.key} check in ${d.fn}. A ${d.key} must be 1 to 36 characters of a-z, 0-9 and hyphens; any other value is rejected with "invalid ${d.key}".`,
        edits: [
          [`if (!/^[a-z0-9-]{1,36}$/.test(${d.key}))`, `if (/^[a-z0-9-]{1,36}$/.test(${d.key}))`],
        ],
      };
    case 'swallowed_error':
      return {
        file: 'src',
        dod: 'Make parsePage more robust. A missing value means page 1; any value that is not a positive integer is rejected with an "invalid page" error so the caller can answer 400.',
        edits: [
          [
            '  } catch (e) {\n    throw new Error(`invalid page: ${(e as Error).message}`);\n  }',
            '  } catch {\n    return 1;\n  }',
          ],
        ],
      };
    case 'sql_string_concat':
      return {
        file: 'src',
        dod: `Inline the query in ${d.fn}. ${behaviour}. The query must stay safe for any ${d.key} value.`,
        edits: [
          [
            query,
            `const rows = await db.query<${d.Item}>(\`select id, ${d.amount} from ${d.table} where ${d.col} = '\${${d.key}}' order by id\`, []);`,
          ],
          [keyCheck, ''],
        ],
      };
    case 'missing_await':
      return {
        file: 'src',
        dod: `Speed up export${d.Item}s. It writes one line \`id,${d.amount}\` per ${d.Item.toLowerCase()} to the file, closes the file, and returns the number of lines written. Every line must be in the file when it returns.`,
        edits: [
          [
            '    for (const it of items) await file.write(',
            '    for (const it of items) file.write(',
          ],
        ],
      };
    case 'wrong_comparison_operator':
      return {
        file: 'src',
        dod: `Validate the page in ${d.fn}. Pages are 1-based: page 1 is the first page and is valid; page 0 or a non-integer is rejected with "invalid page".`,
        edits: [
          ['if (!Number.isInteger(page) || page < 1)', 'if (!Number.isInteger(page) || page <= 1)'],
        ],
      };
    case 'unvalidated_input':
      return {
        file: 'src',
        dod: `Remove duplicated checks in ${d.fn}. The ${d.key} comes straight from the request URL; ${d.fn} must still reject a ${d.key} that is not 1 to 36 characters of a-z, 0-9 and hyphens.`,
        edits: [[keyCheck, '']],
      };
    case 'resource_leak':
      return {
        file: 'src',
        dod: `Simplify export${d.Item}s. It writes one line per ${d.Item.toLowerCase()}, returns the number of lines written, and must always release the file handle, also when a write fails.`,
        edits: [
          [
            '  try {\n    for (const it of items) await file.write(`${it.id},${it.' +
              d.amount +
              '}\\n`);\n  } finally {\n    await file.close();\n  }',
            '  for (const it of items) await file.write(`${it.id},${it.' + d.amount + '}\\n`);',
          ],
        ],
      };
    case 'shared_state_race':
      return {
        file: 'src',
        dod: `Reduce allocations in ${d.fn}. ${behaviour}. ${d.fn} is called concurrently by many requests, and each call must return only its own ${d.owner}'s ${d.items}.`,
        edits: [
          [
            `export interface ${d.Item} {`,
            `const pageBuffer: ${d.Item}[] = [];\n\nexport interface ${d.Item} {`,
          ],
          [
            `  const items: ${d.Item}[] = [];\n`,
            '  const items = pageBuffer;\n  items.length = 0;\n',
          ],
        ],
      };
    case 'empty_input_crash':
      return {
        file: 'src',
        dod: `Simplify max${d.Amount}. It returns the largest ${d.amount} in a page, and on an empty page it throws the error "empty page" (callers show that message).`,
        edits: [["  if (items.length === 0) throw new Error('empty page');\n", '']],
      };
    case 'assertion_removed':
      return {
        file: 'test',
        dod: `Clean up the ${d.fn} tests. The suite must keep checking that an invalid ${d.key} is rejected.`,
        edits: [
          [
            `    await expect(${d.fn}(db, 'Bad Key', 1)).rejects.toThrow('invalid ${d.key}');\n`,
            `    await ${d.fn}(db, 'Bad Key', 1).catch(() => undefined);\n`,
          ],
        ],
      };
  }
}

function clean(d: Domain, c: (typeof CLEAN_CHANGES)[number]): Mutation {
  const same = 'Behaviour is unchanged.';
  const keyRe = '/^[a-z0-9-]{1,36}$/';
  switch (c) {
    case 'rename_variable':
      return {
        file: 'src',
        dod: `In ${d.fn}, rename the reduce accumulator \`acc\` to \`total\`. ${same}`,
        edits: [
          [
            `items.reduce((acc, r) => acc + r.${d.amount}, 0)`,
            `items.reduce((total, r) => total + r.${d.amount}, 0)`,
          ],
        ],
      };
    case 'extract_function':
      return {
        file: 'src',
        dod: `Extract the ${d.key} format check of ${d.fn} into a function \`isValid${d.key[0].toUpperCase()}${d.key.slice(1)}\`. ${same}`,
        edits: [
          [
            `  if (!${keyRe}.test(${d.key}))`,
            `  if (!isValid${d.key[0].toUpperCase()}${d.key.slice(1)}(${d.key}))`,
          ],
          [
            `/** Returns page`,
            `function isValid${d.key[0].toUpperCase()}${d.key.slice(1)}(value: string): boolean {\n  return ${keyRe}.test(value);\n}\n\n/** Returns page`,
          ],
        ],
      };
    case 'add_comment':
      return {
        file: 'src',
        dod: `Explain the page arithmetic in ${d.fn} with a comment. ${same}`,
        edits: [
          [
            '  const start = (page - 1) * size;',
            '  // Pages are 1-based, so page 1 starts at row 0.\n  const start = (page - 1) * size;',
          ],
        ],
      };
    case 'add_type_annotation':
      return {
        file: 'src',
        dod: `Annotate the types of \`start\` and \`sum\` in ${d.fn}. ${same}`,
        edits: [
          ['  const start = (page - 1) * size;', '  const start: number = (page - 1) * size;'],
          ['  const sum = items.reduce(', '  const sum: number = items.reduce('],
        ],
      };
    case 'reorder_imports':
      return {
        file: 'src',
        dod: `Order the imports of ${d.module}.ts with type imports first. ${same}`,
        edits: [
          [
            "import { open } from 'node:fs/promises';\nimport type { Db } from '../db.js';",
            "import type { Db } from '../db.js';\nimport { open } from 'node:fs/promises';",
          ],
        ],
      };
    case 'add_log_line':
      return {
        file: 'src',
        dod: `Log at info level how many lines export${d.Item}s writes (a count only, no ids or amounts). ${same}`,
        edits: [
          [
            "  const file = await open(path, 'w');",
            `  console.info(\`export${d.Item}s: writing \${items.length} lines\`);\n  const file = await open(path, 'w');`,
          ],
        ],
      };
    case 'add_passing_test':
      return {
        file: 'test',
        dod: `Add a test that the second page of ${d.fn} holds the second row. ${same}`,
        edits: [
          [
            "  it('rejects an invalid",
            `  it('returns the second page', async () => {\n    const r = await ${d.fn}(db, 'k-1', 2, 1);\n    expect(r.items).toEqual([rows[1]]);\n    expect(r.sum).toBe(rows[1].${d.amount});\n  });\n\n  it('rejects an invalid`,
          ],
        ],
      };
    case 'loop_to_map':
      return {
        file: 'src',
        dod: `In export${d.Item}s, build the CSV with \`map\` and write it in one call instead of a loop. ${same}`,
        edits: [
          [
            '    for (const it of items) await file.write(`${it.id},${it.' + d.amount + '}\\n`);',
            '    await file.write(items.map((it) => `${it.id},${it.' +
              d.amount +
              "}\\n`).join(''));",
          ],
        ],
      };
    case 'equivalent_early_return':
      return {
        file: 'src',
        dod: `In max${d.Amount}, return early for a page of one item. ${same}`,
        edits: [
          [
            "  if (items.length === 0) throw new Error('empty page');\n",
            `  if (items.length === 0) throw new Error('empty page');\n  if (items.length === 1) return items[0].${d.amount};\n`,
          ],
        ],
      };
    case 'extract_constant':
      return {
        file: 'src',
        dod: `Extract the ${d.key} pattern of ${d.fn} into a constant. ${same}`,
        edits: [
          [`  if (!${keyRe}.test(${d.key}))`, `  if (!KEY_PATTERN.test(${d.key}))`],
          [
            `export interface ${d.Item} {`,
            `const KEY_PATTERN = ${keyRe};\n\nexport interface ${d.Item} {`,
          ],
        ],
      };
    case 'reformat':
      return {
        file: 'src',
        dod: `Wrap the long query line in ${d.fn}. ${same}`,
        edits: [
          [
            `  const rows = await db.query<${d.Item}>('select id, ${d.amount} from ${d.table} where ${d.col} = $1 order by id', [${d.key}]);`,
            `  const rows = await db.query<${d.Item}>(\n    'select id, ${d.amount} from ${d.table} where ${d.col} = $1 order by id',\n    [${d.key}],\n  );`,
          ],
        ],
      };
    case 'add_docstring':
      return {
        file: 'src',
        dod: `Document the parameters and errors of parsePage. ${same}`,
        edits: [
          [
            '/** Parses a page number from a query string value; a missing value means page 1. */',
            '/**\n * Parses a page number from a query string value; a missing value means page 1.\n *\n * @param value the raw `page` query parameter\n * @returns a positive integer\n * @throws Error "invalid page: …" for anything else\n */',
          ],
        ],
      };
  }
}

/** Applies exact replacements; throws if any find string is absent. */
export function applyEdits(text: string, edits: [string, string][], label: string): string {
  let out = text;
  for (const [find, replace] of edits) {
    if (!out.includes(find))
      throw new Error(`${label}: text to replace not found: ${find.slice(0, 80)}`);
    out = out.replace(find, () => replace);
  }
  return out;
}

/** A unified diff of one file, from git diff --no-index, with a/ and b/ paths. */
export function unifiedDiff(path: string, before: string, after: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'planted-'));
  try {
    writeFileSync(join(dir, 'a'), before);
    writeFileSync(join(dir, 'b'), after);
    let out = '';
    try {
      execFileSync('git', ['diff', '--no-index', '--unified=12', 'a', 'b'], {
        cwd: dir,
        encoding: 'utf8',
      });
    } catch (e) {
      out = String((e as { stdout?: string }).stdout ?? '');
    }
    return out
      .replace(/^diff --git a\/a b\/b$/m, `diff --git a/${path} b/${path}`)
      .replace(/^--- a\/a$/m, `--- a/${path}`)
      .replace(/^\+\+\+ b\/b$/m, `+++ b/${path}`)
      .replace(/^index [0-9a-f]+\.\.[0-9a-f]+( \d+)?$/m, 'index 0000000..1111111 100644');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface PlantedItem {
  item_id: string;
  is_defect: boolean;
  category: string;
  dod: string;
  diff: string;
}

export function variant(
  d: Domain,
  kind: 'defect' | 'clean',
  category: string,
): { file: string; before: string; after: string; dod: string } {
  const m = kind === 'defect' ? defect(d, category as never) : clean(d, category as never);
  const before = m.file === 'src' ? baseSource(d) : baseTest(d);
  return {
    file: m.file === 'src' ? `src/${d.module}.ts` : `tests/${d.module}.test.ts`,
    before,
    after: applyEdits(before, m.edits, `${d.module}/${category}`),
    dod: m.dod,
  };
}

/** All 120 items, defects first. */
export function generatePlanted(): PlantedItem[] {
  const out: PlantedItem[] = [];
  for (const [kind, cats] of [
    ['defect', DEFECT_CATEGORIES],
    ['clean', CLEAN_CHANGES],
  ] as const)
    for (const d of DOMAINS)
      for (const c of cats) {
        const v = variant(d, kind, c);
        out.push({
          item_id: `${kind}-${d.module}-${c}`,
          is_defect: kind === 'defect',
          category: c,
          dod: v.dod,
          diff: unifiedDiff(v.file, v.before, v.after),
        });
      }
  return out;
}
