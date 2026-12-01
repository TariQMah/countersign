import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { PlatformError } from '../errors.js';

/** The eval task format, one JSON object per line. */
export const evalTaskSchema = z.object({
  id: z.string().min(1),
  ticket_type: z.string().min(1),
  call: z.string().min(1),
  vars: z.record(z.string(), z.unknown()),
  expected: z.unknown().optional(),
  compare_keys: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
});
export type EvalTask = z.infer<typeof evalTaskSchema>;

export function parseEvalTasks(text: string, label = 'tasks'): EvalTask[] {
  return text
    .split('\n')
    .map((l, i) => [l.trim(), i + 1] as const)
    .filter(([l]) => l)
    .map(([l, n]) => {
      let v: unknown;
      try {
        v = JSON.parse(l);
      } catch {
        throw new PlatformError('bad_tasks', `${label} line ${n}: not JSON`);
      }
      const r = evalTaskSchema.safeParse(v);
      if (!r.success)
        throw new PlatformError(
          'bad_tasks',
          `${label} line ${n}: ${r.error.issues[0].path.join('.')} ${r.error.issues[0].message}`,
        );
      return r.data;
    });
}

export function readEvalTasks(path: string): EvalTask[] {
  return parseEvalTasks(readFileSync(path, 'utf8'), path);
}

/** Deep equality on plain JSON values. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => deepEqual(x, bb[i]));
  }
  const ka = Object.keys(a as object).sort();
  const kb = Object.keys(b as object).sort();
  return (
    deepEqual(ka, kb) &&
    ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

/** A task passes on parsed output when parsed is not null and every compare key equals the expected value. */
export function matchesExpected(
  task: Pick<EvalTask, 'expected' | 'compare_keys'>,
  parsed: unknown,
): boolean {
  if (parsed === null || parsed === undefined) return false;
  if (task.expected === undefined) return true;
  const keys = task.compare_keys ?? [];
  const exp = task.expected as Record<string, unknown>;
  const got = parsed as Record<string, unknown>;
  return keys.every((k) => deepEqual(got?.[k], exp?.[k]));
}
