/** Helpers to read a unified diff (git diff output). */

export function isDiff(text: string): boolean {
  return /^diff --git /m.test(text.slice(0, 2000)) && text.trimStart().startsWith('diff --git ');
}

/** Every path a diff touches (old and new names). */
export function changedPaths(diff: string): string[] {
  const out = new Set<string>();
  for (const line of diff.split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) {
      out.add(m[1]);
      out.add(m[2]);
    }
    const r = /^rename (?:from|to) (.+)$/.exec(line);
    if (r) out.add(r[1]);
  }
  return [...out];
}

export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

/** The added lines of a diff, with the new-file path and line number of each. */
export function addedLines(diff: string): AddedLine[] {
  const out: AddedLine[] = [];
  let file = '';
  let line = 0;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      file = '';
      continue;
    }
    if (raw.startsWith('+++ ')) {
      file = raw.slice(4).replace(/^b\//, '').trim();
      continue;
    }
    if (raw.startsWith('--- ')) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (!file) continue;
    if (raw.startsWith('+')) {
      out.push({ file, line, text: raw.slice(1) });
      line++;
    } else if (raw.startsWith(' ')) line++;
  }
  return out;
}
