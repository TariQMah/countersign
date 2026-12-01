import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import '../../src/review/checks/all.js';
import { CHECKS, type CheckInput } from '../../src/review/checks/index.js';
import { saveArtifact } from '../../src/review/artifacts.js';
import { runL0 } from '../../src/review/l0.js';
import { globToRegExp } from '../../src/review/glob.js';
import { addedLines, changedPaths } from '../../src/review/diff.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

const business = {
  slug: 'demo',
  name: 'Demo',
  allowedDomains: ['example.com', 'acme.io'],
  bannedClaims: ['guaranteed results', '#not a claim'.slice(1)],
};
const repo = {
  test_command: 'true',
  lint_command: 'true',
  allowed_paths: null,
  pii_allow_globs: ['tests/fixtures/**'],
};

function diffOf(file: string, added: string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${file}`,
    `@@ -0,0 +1,${added.length} @@`,
    ...added.map((l) => `+${l}`),
    '',
  ].join('\n');
}

const input = (text: string, over: Partial<CheckInput> = {}): CheckInput => ({
  text,
  extra: {},
  params: {},
  business,
  repo,
  ...over,
});
const run = (name: string, i: CheckInput) => CHECKS[name](i);

const AWS = 'AKIAABCDEFGHIJKLMNOP';
const GH = 'ghp_' + 'a'.repeat(36);
const EMAIL = 'jane.doe@realmail.org';
const PHONE = '+15551234567';

describe('L0 checks', () => {
  const cases: [string, CheckInput, CheckInput, string?][] = [
    [
      'protected_paths',
      input(diffOf('.github/workflows/ci.yml', ['x'])),
      input(diffOf('src/a.ts', ['x'])),
    ],
    [
      'secret_scan',
      input(diffOf('src/a.ts', [`const k = '${AWS}';`])),
      input(diffOf('src/a.ts', ['const k = 1;'])),
      AWS,
    ],
    ['secret_scan', input(`token: "${GH}"`), input('no secrets here'), GH],
    [
      'pii_scan',
      input(diffOf('src/a.ts', [`// contact ${EMAIL}`])),
      input(diffOf('tests/fixtures/u.json', [`"${EMAIL}"`])),
      EMAIL,
    ],
    [
      'pii_scan',
      input(`call ${PHONE}`),
      input('write to team@example.com or ops@app.acme.io'),
      PHONE,
    ],
    [
      'length',
      input('short', { params: { min_chars: 10, max_chars: 20 } }),
      input('just right!!', { params: { min_chars: 10, max_chars: 20 } }),
    ],
    [
      'length',
      input('x'.repeat(21), { params: { min_chars: 10, max_chars: 20 } }),
      input('x'.repeat(20), { params: { min_chars: 10, max_chars: 20 } }),
    ],
    [
      'link_policy',
      input('see https://evil.test/page', { params: { max_links: 1 } }),
      input('see https://www.example.com/a', { params: { max_links: 1 } }),
    ],
    [
      'link_policy',
      input('https://example.com/a and https://acme.io/b', { params: { max_links: 1 } }),
      input('https://acme.io/b', { params: { max_links: 1 } }),
    ],
    ['banned_claims', input('We offer GUARANTEED RESULTS.'), input('We try hard.')],
    [
      'merge_fields',
      input('Hi {{first_name}}, {{unsubscribe_url}}'),
      input('Hi {{email}}, {{unsubscribe_url}}'),
    ],
    ['unsubscribe', input('Hello there'), input('Bye {{unsubscribe_url}}')],
  ];

  it.each(cases)('%s fails and passes as expected', async (name, bad, good, secret) => {
    const f = await run(name, bad);
    expect(f.pass).toBe(false);
    expect(f.reasons.length).toBeGreaterThan(0);
    if (secret) for (const r of f.reasons) expect(r).not.toContain(secret);
    expect((await run(name, good)).pass).toBe(true);
  });

  it('protected_paths fails a path outside allowed_paths', async () => {
    const r = await run(
      'protected_paths',
      input(diffOf('src/a.ts', ['x']), { repo: { ...repo, allowed_paths: ['warehouse/**'] } }),
    );
    expect(r.pass).toBe(false);
    expect(
      (
        await run(
          'protected_paths',
          input(diffOf('warehouse/x/run.ts', ['x']), {
            repo: { ...repo, allowed_paths: ['warehouse/**'] },
          }),
        )
      ).pass,
    ).toBe(true);
  });

  it('tests and lint run the repository commands in the worktree', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'wt-'));
    writeFileSync(join(wt, 'ok'), '');
    expect(
      (
        await run(
          'tests',
          input('', { worktree: wt, repo: { ...repo, test_command: 'test -f ok' } }),
        )
      ).pass,
    ).toBe(true);
    const bad = await run(
      'lint',
      input('', { worktree: wt, repo: { ...repo, lint_command: 'echo lint broke; exit 3' } }),
    );
    expect(bad).toEqual({ pass: false, reasons: ['lint broke\n'] });
    const slow = await run(
      'tests',
      input('', { worktree: wt, timeoutSeconds: 1, repo: { ...repo, test_command: 'sleep 5' } }),
    );
    expect(slow.pass).toBe(false);
    expect(slow.reasons[0]).toContain('longer than 1 seconds');
  });

  it('diff helpers and globs', () => {
    const d = diffOf('src/x.ts', ['a', 'b']);
    expect(changedPaths(d)).toEqual(['src/x.ts']);
    expect(addedLines(d)).toEqual([
      { file: 'src/x.ts', line: 1, text: 'a' },
      { file: 'src/x.ts', line: 2, text: 'b' },
    ]);
    expect(globToRegExp('.github/**').test('.github/workflows/ci.yml')).toBe(true);
    expect(globToRegExp('db/migrations/**').test('db/migrations/0001.sql')).toBe(true);
    expect(globToRegExp('**/*.sh').test('a/b/c.sh')).toBe(true);
    expect(globToRegExp('**/*.sh').test('c.sh')).toBe(true);
    expect(globToRegExp('src/*.ts').test('src/a/b.ts')).toBe(false);
  });
});

describe('runL0', () => {
  let d: TestDeps;
  beforeAll(async () => {
    d = await makeDeps();
  });
  afterAll(async () => d.testDb.drop());

  it('inserts one L0 reviews row per check with reviewer l0:<name>', async () => {
    const b = (await d.db.query('select id, slug from businesses')).rows[0];
    const a = await saveArtifact(d.db, mkdtempSync(join(tmpdir(), 'data-')), {
      business: b,
      kind: 'text',
      content: 'Hello',
      summary: 's',
    });
    await runL0(d.db, {
      artifact: a,
      type: { checks: ['length', 'unsubscribe'], check_params: { min_chars: 1, max_chars: 100 } },
      checked: { text: 'Hello' },
      business,
    });
    const rows = (
      await d.db.query(
        'select level, reviewer, verdict, artifact_sha256 from reviews order by reviewer',
      )
    ).rows;
    expect(rows).toEqual([
      { level: 'L0', reviewer: 'l0:length', verdict: 'pass', artifact_sha256: a.sha256 },
      { level: 'L0', reviewer: 'l0:unsubscribe', verdict: 'fail', artifact_sha256: a.sha256 },
    ]);
  });
});
