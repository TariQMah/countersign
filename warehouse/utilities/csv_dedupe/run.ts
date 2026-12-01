// csv_dedupe: reads {rows, keys?} as JSON on standard input, writes {rows, removed}.
import { stdin, stdout } from 'node:process';

export interface Input {
  rows: Record<string, unknown>[];
  keys?: string[];
}

export function dedupe(input: Input): { rows: Record<string, unknown>[]; removed: number } {
  const seen = new Set<string>();
  const rows: Record<string, unknown>[] = [];
  for (const row of input.rows) {
    const cols = input.keys?.length ? input.keys : Object.keys(row).sort();
    const key = JSON.stringify(cols.map((c) => row[c] ?? null));
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  return { rows, removed: input.rows.length - rows.length };
}

async function main() {
  let text = '';
  for await (const chunk of stdin) text += chunk;
  stdout.write(JSON.stringify(dedupe(JSON.parse(text) as Input)));
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)) await main();
