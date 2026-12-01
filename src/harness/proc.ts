import { spawn } from 'node:child_process';

export interface ProcResult {
  code: number;
  output: string;
  timedOut: boolean;
  ms: number;
}

/** Runs a command, capturing stdout and stderr together, with an optional stdin and timeout. */
export function runProc(
  cmd: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeoutSeconds?: number;
    maxBytes?: number;
  } = {},
): Promise<ProcResult> {
  const start = process.hrtime.bigint();
  const max = opts.maxBytes ?? 8 * 1024 * 1024;
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const take = (b: Buffer) => {
      if (size < max) chunks.push(b);
      size += b.length;
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let timedOut = false;
    const timer =
      opts.timeoutSeconds !== undefined
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, opts.timeoutSeconds * 1000)
        : undefined;
    child.on('error', (e) => {
      chunks.push(Buffer.from(String(e.message)));
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        output: Buffer.concat(chunks).toString('utf8'),
        timedOut,
        ms: Number((process.hrtime.bigint() - start) / 1_000_000n),
      });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input ?? '');
  });
}

/** Runs a shell command line with `sh -c`. */
export function runShell(
  line: string,
  opts: Parameters<typeof runProc>[2] = {},
): Promise<ProcResult> {
  return runProc('sh', ['-c', line], opts);
}

/** The environment given to untrusted code: seats and repository commands. */
export function restrictedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    LANG: process.env.LANG ?? 'C.UTF-8',
    ...extra,
  };
}
