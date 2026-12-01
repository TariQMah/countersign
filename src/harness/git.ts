import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PlatformError } from '../errors.js';
import { restrictedEnv, runProc } from './proc.js';

let askpassPath: string | undefined;

/** A GIT_ASKPASS script that reads the token from the environment, so no token is written to disk. */
function askpass(): string {
  if (!askpassPath) {
    const dir = mkdtempSync(join(tmpdir(), 'platform-askpass-'));
    askpassPath = join(dir, 'askpass.sh');
    writeFileSync(
      askpassPath,
      '#!/bin/sh\ncase "$1" in\n  Username*) echo x-access-token ;;\n  *) echo "$PLATFORM_GIT_TOKEN" ;;\nesac\n',
    );
    chmodSync(askpassPath, 0o700);
  }
  return askpassPath;
}

export interface Git {
  (args: string[], cwd: string): Promise<string>;
  try(args: string[], cwd: string): Promise<{ code: number; output: string }>;
}

/** A git runner. With a token, HTTPS remotes authenticate through GIT_ASKPASS. */
export function gitRunner(token?: string): Git {
  const env = (): NodeJS.ProcessEnv => ({
    ...restrictedEnv(),
    GIT_TERMINAL_PROMPT: '0',
    ...(token ? { GIT_ASKPASS: askpass(), PLATFORM_GIT_TOKEN: token } : {}),
  });
  const tryRun = async (args: string[], cwd: string) => {
    const r = await runProc('git', args, { cwd, env: env() });
    return { code: r.code, output: r.output };
  };
  const run = (async (args: string[], cwd: string) => {
    const r = await tryRun(args, cwd);
    if (r.code !== 0)
      throw new PlatformError(
        'git_failed',
        `git ${args[0]} failed: ${r.output
          .trim()
          .slice(-500)
          .replace(token ?? '\u0000', '***')}`,
      );
    return r.output.trim();
  }) as Git;
  run.try = tryRun;
  return run;
}

/** Ensures a clone of gitUrl at dir and fetches origin. */
export async function ensureClone(git: Git, gitUrl: string, dir: string): Promise<void> {
  if (!existsSync(join(dir, '.git')) && !existsSync(join(dir, 'HEAD'))) {
    mkdirSync(dirname(dir), { recursive: true });
    await git(['clone', '--no-checkout', gitUrl, dir], dirname(dir));
  }
  await git(['fetch', '--prune', 'origin'], dir);
}
