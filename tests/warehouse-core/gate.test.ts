import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { Config } from '../../src/config/loader.js';
import { changedUtilities, gateUtility, importsOf } from '../../src/warehouse/gate.js';

const config = new Config();
const card = (name: string, summary: string, tags: string[]) => ({
  name,
  version: '1.0.0',
  kind: 'script',
  summary,
  tags,
  side_effects: 'none',
  owner_agent: 'engineer',
  team: 'build',
  inputs: { type: 'object' },
  outputs: { type: 'object' },
  example: { input: {}, output: {} },
});

/** A root holding csv_dedupe and one utility under test. */
function root(
  o: {
    name?: string;
    card?: object;
    run?: string;
    test?: boolean;
    extra?: Record<string, string>;
  } = {},
) {
  const r = mkdtempSync(join(tmpdir(), 'gate-'));
  cpSync('warehouse', join(r, 'warehouse'), { recursive: true });
  mkdirSync(join(r, 'tests', 'warehouse'), { recursive: true });
  const name = o.name ?? 'text_wrap';
  const dir = join(r, 'warehouse', 'utilities', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'card.yaml'),
    stringify(o.card ?? card(name, 'Wraps long text lines at a given width', ['text', 'wrap'])),
  );
  writeFileSync(
    join(dir, 'run.ts'),
    o.run ?? "import { stdin } from 'node:process';\nexport const x = stdin;\n",
  );
  for (const [f, t] of Object.entries(o.extra ?? {})) writeFileSync(join(dir, f), t);
  if (o.test !== false)
    writeFileSync(join(r, 'tests', 'warehouse', `${name}.test.ts`), '// test\n');
  return { r, name };
}
const gate = (x: { r: string; name: string }) =>
  gateUtility(x.name, { root: x.r, config, runTest: () => true });
const rules = (x: { r: string; name: string }) => gate(x).map((f) => f.rule);

describe('contribution gate', () => {
  it('a clean utility passes', () => {
    expect(gate(root())).toEqual([]);
  });

  it('a missing test, a business slug, an import outside the allowlist, a duplicate card: each fails naming the rule', () => {
    const missing = gate(root({ test: false }));
    expect(missing).toEqual([{ rule: 2, reason: 'tests/warehouse/text_wrap.test.ts is missing' }]);

    const slug = gate(root({ run: "export const who = 'demo';\n" }));
    expect(slug).toEqual([
      { rule: 4, reason: 'warehouse/utilities/text_wrap/run.ts contains the business slug demo' },
    ]);

    const imp = gate(root({ run: "import leftPad from 'left-pad';\nexport const x = leftPad;\n" }));
    expect(imp).toEqual([
      { rule: 3, reason: 'run.ts imports left-pad, which is not in warehouse/allowlist.lock' },
    ]);

    const dup = gate(
      root({
        name: 'csv_dedupe2',
        card: card(
          'csv_dedupe2',
          'Removes duplicate rows from CSV data, comparing the chosen columns or whole rows',
          ['csv', 'dedupe', 'duplicate', 'rows', 'cleanup'],
        ),
      }),
    );
    expect(dup).toHaveLength(1);
    expect(dup[0].rule).toBe(5);
    expect(dup[0].reason).toMatch(/overlaps csv_dedupe by .*a duplicate/);
  });

  it('the other rules: card schema and side effects, failing test, secrets and contacts, size', () => {
    expect(
      rules(root({ card: { ...card('text_wrap', 'Wraps text', ['text']), side_effects: 'send' } })),
    ).toEqual([1]);
    const x = root();
    expect(gateUtility(x.name, { root: x.r, config, runTest: () => false })[0]).toEqual({
      rule: 2,
      reason: 'tests/warehouse/text_wrap.test.ts fails',
    });
    expect(
      rules(root({ extra: { 'notes.txt': 'mail jo@somewhere.org or call +4915112345678' } })),
    ).toEqual([4, 4]);
    expect(rules(root({ extra: { 'k.txt': 'sk-ant-api03-' + 'a'.repeat(40) } }))).toContain(4);
    expect(rules(root({ extra: { 'big.txt': 'x'.repeat(210 * 1024) } }))).toEqual([6]);
    const rel = root({ run: "import { a } from './helper.js';\nexport const x = a;\n" });
    expect(rules(rel)).toEqual([3]);
    rmSync(rel.r, { recursive: true, force: true });
  });

  it('reads imports and changed utility folders', () => {
    expect(
      importsOf(
        "import a from 'node:fs';\nimport { b } from '@scope/pkg/sub';\nconst c = await import('zod');\nexport * from 'yaml';",
      ).sort(),
    ).toEqual(['@scope/pkg/sub', 'node:fs', 'yaml', 'zod']);
    expect(
      changedUtilities([
        'warehouse/utilities/a/run.ts',
        'warehouse/utilities/a/card.yaml',
        'warehouse/index.json',
        'warehouse/utilities/b/run.ts',
      ]),
    ).toEqual(['a', 'b']);
  });
});
