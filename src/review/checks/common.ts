import { addedLines, isDiff } from '../diff.js';
import { matchesAny } from '../glob.js';
import type { CheckInput, CheckResult } from './index.js';

export const pass = (): CheckResult => ({ pass: true, reasons: [] });
export const fail = (reasons: string[]): CheckResult => ({ pass: false, reasons });

/** Lines to scan: added lines of a diff (file and line), or each line of a text (line and column). */
export function lines(
  input: CheckInput,
  skipGlobs: readonly string[] = [],
): { where: string; text: string }[] {
  if (isDiff(input.text))
    return addedLines(input.text)
      .filter((l) => !matchesAny(l.file, skipGlobs))
      .map((l) => ({ where: `${l.file}:${l.line}`, text: l.text }));
  return input.text.split('\n').map((text, i) => ({ where: `line ${i + 1}`, text }));
}
