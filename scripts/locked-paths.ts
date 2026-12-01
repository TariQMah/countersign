// The locked-paths check. Fails a pull request that changes a locked path unless the
// pull request carries the label owner-change. In CI it reads the changed files from git and the
// labels from the GitHub event payload.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { globToRegExp } from '../src/review/glob.js';

export const LOCKED_PATHS = [
  'config/agents/**/charter.md',
  'config/agents/**/rubrics/**',
  'config/**/evals/**',
  'config/tiers.yaml',
  'config/models.catalog.yaml',
  'config/prompts/l1_checker.md',
  'config/prompts/l3_review.md',
  'config/prompts/premortem.md',
  'warehouse/allowlist.lock',
  '.github/**',
];
export const OWNER_LABEL = 'owner-change';

export function lockedChanges(files: string[]): string[] {
  const res = LOCKED_PATHS.map(globToRegExp);
  return files.filter((f) => res.some((r) => r.test(f)));
}

export function lockedPathsVerdict(
  files: string[],
  labels: string[],
): { pass: boolean; locked: string[] } {
  const locked = lockedChanges(files);
  return { pass: locked.length === 0 || labels.includes(OWNER_LABEL), locked };
}

function main() {
  const [base, head] = process.argv.slice(2);
  const files = execFileSync('git', ['diff', '--name-only', `${base}...${head}`], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  const event = process.env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
    : {};
  const labels: string[] = (event.pull_request?.labels ?? []).map((l: { name: string }) => l.name);
  const v = lockedPathsVerdict(files, labels);
  if (v.locked.length)
    process.stdout.write(`Locked paths changed:\n${v.locked.map((f) => `  ${f}`).join('\n')}\n`);
  if (!v.pass) {
    process.stdout.write(
      `This pull request needs the label ${OWNER_LABEL}, which only the owner applies.\n`,
    );
    process.exit(1);
  }
  process.stdout.write('locked-paths: ok\n');
}

if (process.argv[1]?.endsWith('locked-paths.ts')) main();
