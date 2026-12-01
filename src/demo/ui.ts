/** Terminal output for `countersign demo`: plain text, with colour only on a TTY and without NO_COLOR. */
const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: number) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const c = {
  bold: paint(1),
  dim: paint(2),
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  cyan: paint(36),
};

type Write = (s: string) => void;

export class Narrator {
  constructor(private readonly write: Write = (s) => process.stdout.write(s)) {}

  line(s = ''): void {
    this.write(s + '\n');
  }

  chapter(n: number, title: string, intro: string): void {
    this.line();
    this.line(c.bold(`${n}. ${title}`));
    this.line(c.dim(wrap(intro, 78, '   ')));
    this.line();
  }

  step(s: string): void {
    this.line(`   ${c.cyan('→')} ${s}`);
  }

  ok(s: string): void {
    this.line(`     ${c.green('✓')} ${s}`);
  }

  no(s: string): void {
    this.line(`     ${c.red('✗')} ${s}`);
  }

  note(s: string): void {
    this.line(c.dim(wrap(s, 78, '     ')));
  }

  /** A message the owner would receive (Telegram in production). */
  message(s: string): void {
    for (const l of s.split('\n'))
      for (const w of l ? wrap(l, 74, '').split('\n') : [''])
        this.line(`     ${c.yellow('│')} ${w}`);
  }

  hold(s: string): void {
    this.line(`     ${c.yellow('…')} ${s}`);
  }

  table(rows: string[][], header?: string[]): void {
    const all = header ? [header, ...rows] : rows;
    const widths = all[0].map((_, i) => Math.max(...all.map((r) => (r[i] ?? '').length)));
    const fmt = (r: string[]) =>
      '     ' +
      r.map((cell, i) => (i === r.length - 1 ? cell : (cell ?? '').padEnd(widths[i]))).join('  ');
    if (header) this.line(c.dim(fmt(header)));
    for (const r of rows) this.line(fmt(r));
  }
}

export function wrap(text: string, width: number, indent: string): string {
  const out: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/)) {
    if (cur && indent.length + cur.length + 1 + word.length > width) {
      out.push(indent + cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  if (cur) out.push(indent + cur);
  return out.join('\n');
}

export const usd = (musd: number): string =>
  `$${(musd / 1_000_000).toFixed(musd < 10_000 ? 4 : 2)}`;
