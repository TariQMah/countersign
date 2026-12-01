import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, relative } from 'node:path';
import { parse } from 'yaml';
import { wordOverlap } from '../chief/instruction.js';
import type { Config } from '../config/loader.js';
import { EMAIL_PATTERN, PHONE_PATTERN, SECRET_PATTERNS } from '../review/checks/patterns.js';
import { cardSchema, utilitiesDir } from './card.js';

export const GATE_MAX_BYTES = 200 * 1024;

export interface GateFailure {
  rule: number;
  reason: string;
}

export interface GateOptions {
  root: string;
  config: Config;
  /** Runs the utility's test file; returns true when it passes. Default: vitest. */
  runTest?: (testFile: string) => boolean;
}

/** warehouse/allowlist.lock: a YAML list of {name, version, checked_on}. */
export function allowlist(root: string): { name: string; version: string; checked_on: string }[] {
  const p = join(root, 'warehouse', 'allowlist.lock');
  if (!existsSync(p)) return [];
  const v = parse(readFileSync(p, 'utf8'));
  return Array.isArray(v) ? v : [];
}

function filesIn(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesIn(p));
    else out.push(p);
  }
  return out;
}

/** The module specifiers run.ts imports (static, dynamic and require). */
export function importsOf(source: string): string[] {
  const out = new Set<string>();
  const res = [
    /\bimport\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of res) for (const m of source.matchAll(re)) out.add(m[1]);
  return [...out];
}

const packageOf = (spec: string) =>
  spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];

function cardText(c: { name?: string; summary?: string; tags?: string[] }): string {
  return [c.name ?? '', c.summary ?? '', ...(c.tags ?? [])].join(' ').replace(/_/g, ' ');
}

/** The six contribution rules for one utility folder. An empty list means it passes. */
export function gateUtility(name: string, o: GateOptions): GateFailure[] {
  const f: GateFailure[] = [];
  const dir = join(utilitiesDir(o.root), name);
  if (!existsSync(dir)) return [{ rule: 1, reason: `warehouse/utilities/${name} does not exist` }];

  // 1. card.yaml matches the schema and side_effects is none.
  let card: { name?: string; summary?: string; tags?: string[] } = {};
  const cardPath = join(dir, 'card.yaml');
  if (!existsSync(cardPath)) f.push({ rule: 1, reason: 'card.yaml is missing' });
  else {
    const raw = parse(readFileSync(cardPath, 'utf8'));
    const r = cardSchema.safeParse(raw);
    if (!r.success)
      f.push({
        rule: 1,
        reason: `card.yaml: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      });
    else if (r.data.name !== name)
      f.push({ rule: 1, reason: `card.yaml names ${r.data.name}, not the folder ${name}` });
    card = (raw ?? {}) as typeof card;
  }

  // 2. Its test file exists and passes.
  const testFile = join(o.root, 'tests', 'warehouse', `${name}.test.ts`);
  if (!existsSync(testFile))
    f.push({ rule: 2, reason: `tests/warehouse/${name}.test.ts is missing` });
  else {
    const run =
      o.runTest ??
      ((t: string) =>
        spawnSync('pnpm', ['exec', 'vitest', 'run', relative(o.root, t)], {
          cwd: o.root,
          stdio: 'ignore',
        }).status === 0);
    if (!run(testFile)) f.push({ rule: 2, reason: `tests/warehouse/${name}.test.ts fails` });
  }

  // 3. run.ts imports only Node built-ins and allowlisted packages.
  const runPath = join(dir, 'run.ts');
  if (!existsSync(runPath)) f.push({ rule: 3, reason: 'run.ts is missing' });
  else {
    const allowed = new Set(allowlist(o.root).map((p) => p.name));
    const builtins = new Set(builtinModules);
    for (const spec of importsOf(readFileSync(runPath, 'utf8'))) {
      if (spec.startsWith('node:') || builtins.has(spec)) continue;
      if (spec.startsWith('.') || spec.startsWith('/'))
        f.push({ rule: 3, reason: `run.ts imports the file ${spec}; utilities are one file` });
      else if (!allowed.has(packageOf(spec)))
        f.push({
          rule: 3,
          reason: `run.ts imports ${packageOf(spec)}, which is not in warehouse/allowlist.lock`,
        });
    }
  }

  // 4. No business slug, allowed domain, secret, email or phone number in any file.
  const businesses = o.config.businesses();
  const domains = businesses.flatMap((b) => o.config.business(b).allowed_domains);
  const files = filesIn(dir);
  for (const file of files) {
    // A file above the folder limit already fails rule 6; scanning it would only be slow.
    if (statSync(file).size > GATE_MAX_BYTES) continue;
    const text = readFileSync(file, 'utf8');
    const rel = relative(o.root, file);
    for (const slug of businesses)
      if (new RegExp(`(?<![A-Za-z0-9_-])${slug}(?![A-Za-z0-9_-])`, 'i').test(text))
        f.push({ rule: 4, reason: `${rel} contains the business slug ${slug}` });
    for (const d of domains)
      if (text.toLowerCase().includes(d.toLowerCase()))
        f.push({ rule: 4, reason: `${rel} contains the domain ${d}` });
    if (SECRET_PATTERNS.some((p) => new RegExp(p.source, p.flags.replace('g', '')).test(text)))
      f.push({ rule: 4, reason: `${rel} contains something that looks like a secret` });
    if (new RegExp(EMAIL_PATTERN.source).test(text))
      f.push({ rule: 4, reason: `${rel} contains an email address` });
    if (new RegExp(PHONE_PATTERN.source).test(text))
      f.push({ rule: 4, reason: `${rel} contains a phone number` });
  }

  // 5. Not a duplicate of another card.
  const limit = o.config.platform().warehouse.duplicate_score;
  for (const other of readdirSync(utilitiesDir(o.root), { withFileTypes: true })) {
    if (!other.isDirectory() || other.name === name) continue;
    const p = join(utilitiesDir(o.root), other.name, 'card.yaml');
    if (!existsSync(p)) continue;
    const score = wordOverlap(cardText(card), cardText(parse(readFileSync(p, 'utf8')) ?? {}));
    if (score >= limit)
      f.push({
        rule: 5,
        reason: `the card overlaps ${other.name} by ${score.toFixed(2)} (at least ${limit}): a duplicate`,
      });
  }

  // 6. At most 200 KB.
  const bytes = files.reduce((n, file) => n + statSync(file).size, 0);
  if (bytes > GATE_MAX_BYTES)
    f.push({ rule: 6, reason: `the folder is ${bytes} bytes, above ${GATE_MAX_BYTES}` });
  return f;
}

/** The utility folders a list of changed files touches. */
export function changedUtilities(files: string[]): string[] {
  return [
    ...new Set(
      files
        .map((p) => /^warehouse\/utilities\/([^/]+)\//.exec(p)?.[1])
        .filter((x): x is string => Boolean(x)),
    ),
  ].sort();
}
