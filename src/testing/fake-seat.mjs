#!/usr/bin/env node
// FakeSeat: stands in for a coding seat in tests. Plain JavaScript so it runs with
// only PATH, HOME, LANG and CODEX_HOME in its environment.
//
// Options (single behaviour):
//   --patch <file>     git apply this patch in the working directory
//   --print <text>     print this text (\n escapes allowed)
//   --exit <code>      exit code (default 0)
//   --usage <in:out>   print a JSON usage record with these token counts
//   --env-out <path>  write the names of its environment variables, one per line
//   --prompt-file <p>  write the prompt it received on standard input
// Option (one behaviour per invocation):
//   --plan <file>      JSON array of {patch, print, exit, usage}; the Nth call uses
//                      entry N (the last entry repeats). A counter file <plan>.count
//                      records the calls.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

let prompt;
try {
  prompt = readFileSync(0, 'utf8');
} catch {
  prompt = '';
}

let step = {
  patch: opt('--patch'),
  print: opt('--print'),
  exit: opt('--exit') ? Number(opt('--exit')) : 0,
  usage: opt('--usage'),
};
const plan = opt('--plan');
if (plan) {
  const entries = JSON.parse(readFileSync(plan, 'utf8'));
  const counter = plan + '.count';
  const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
  writeFileSync(counter, String(n + 1));
  step = { exit: 0, ...entries[Math.min(n, entries.length - 1)] };
}

const envFile = opt('--env-out');
if (envFile) writeFileSync(envFile, Object.keys(process.env).sort().join('\n') + '\n');
const promptFile = opt('--prompt-file');
if (promptFile) appendFileSync(promptFile, prompt + '\n=====\n');

if (step.patch) execFileSync('git', ['apply', step.patch], { stdio: 'inherit' });
if (step.usage) {
  const [i, o] = String(step.usage).split(':').map(Number);
  process.stdout.write(
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: i, output_tokens: o } }) + '\n',
  );
}
if (step.print) process.stdout.write(String(step.print).replace(/\\n/g, '\n') + '\n');
process.exit(step.exit ?? 0);
