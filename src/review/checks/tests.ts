import { restrictedEnv, runShell } from '../../harness/proc.js';
import { registerCheck, type CheckFn, type CheckInput, type CheckResult } from './index.js';

async function repoCommand(
  input: CheckInput,
  which: 'test_command' | 'lint_command',
): Promise<CheckResult> {
  if (!input.worktree || !input.repo)
    return { pass: false, reasons: [`${which} check needs a worktree`] };
  const limit = input.timeoutSeconds ?? 900;
  const r = await runShell(input.repo[which], {
    cwd: input.worktree,
    env: restrictedEnv(),
    timeoutSeconds: limit,
  });
  if (r.timedOut)
    return {
      pass: false,
      reasons: [`${which} ran longer than ${limit} seconds`, r.output.slice(-2000)],
    };
  if (r.code !== 0) return { pass: false, reasons: [r.output.slice(-2000)] };
  return { pass: true, reasons: [] };
}

/** tests: the repository's test_command in the worktree, within check_timeout_seconds. */
export const tests: CheckFn = (input) => repoCommand(input, 'test_command');

registerCheck('tests', tests);
