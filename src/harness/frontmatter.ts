/** The ticket front-matter block. */
export interface FrontMatter {
  type: string;
  repo: string | null;
  goal: string;
  dod: string;
  params: Record<string, unknown> | null;
}

export const FRONT_MATTER_TEMPLATE = [
  '---',
  'type: pull_request',
  'repo: product',
  'goal: business',
  'dod: HELLO.md exists and contains the word hello',
  '---',
].join('\n');

const KEYS = new Set(['type', 'repo', 'goal', 'dod', 'params']);

export type ParseResult =
  { ok: true; value: FrontMatter; text: string } | { ok: false; problem: string };

/** Parses the block at the start of a ticket body. Values are the text after the first colon. */
export function parseFrontMatter(body: string): ParseResult {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---')
    return { ok: false, problem: 'the body does not begin with a --- line' };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) return { ok: false, problem: 'the front-matter block has no closing --- line' };
  const values: Record<string, string> = {};
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    const i = line.indexOf(':');
    if (i < 0) return { ok: false, problem: `line "${line.trim()}" is not key: value` };
    const key = line.slice(0, i).trim();
    if (!KEYS.has(key)) return { ok: false, problem: `unknown key ${key}` };
    if (key in values) return { ok: false, problem: `key ${key} appears twice` };
    values[key] = line.slice(i + 1).trim();
  }
  if (!values.type) return { ok: false, problem: 'type is missing' };
  if (!values.goal) return { ok: false, problem: 'goal is missing' };
  if (!values.dod) return { ok: false, problem: 'dod is missing' };
  let params: Record<string, unknown> | null = null;
  if (values.params) {
    try {
      const p: unknown = JSON.parse(values.params);
      if (!p || typeof p !== 'object' || Array.isArray(p))
        return { ok: false, problem: 'params is not a JSON object' };
      params = p as Record<string, unknown>;
    } catch {
      return { ok: false, problem: 'params is not valid JSON' };
    }
  }
  return {
    ok: true,
    value: {
      type: values.type,
      repo: values.repo || null,
      goal: values.goal,
      dod: values.dod,
      params,
    },
    text: lines.slice(end + 1).join('\n'),
  };
}

export function buildFrontMatter(fm: {
  type: string;
  repo?: string | null;
  goal?: string | null;
  dod: string;
  params?: Record<string, unknown> | null;
}): string {
  const lines = ['---', `type: ${fm.type}`];
  if (fm.repo) lines.push(`repo: ${fm.repo}`);
  lines.push(`goal: ${fm.goal || 'business'}`);
  lines.push(`dod: ${fm.dod.replace(/\s*\n\s*/g, ' ').trim()}`);
  if (fm.params) lines.push(`params: ${JSON.stringify(fm.params)}`);
  lines.push('---');
  return lines.join('\n');
}
