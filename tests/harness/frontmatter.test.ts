import { describe, expect, it } from 'vitest';
import {
  buildFrontMatter,
  FRONT_MATTER_TEMPLATE,
  parseFrontMatter,
} from '../../src/harness/frontmatter.js';

describe('front matter', () => {
  it('parses the template', () => {
    const r = parseFrontMatter(FRONT_MATTER_TEMPLATE + '\ntext');
    expect(r).toEqual({
      ok: true,
      value: {
        type: 'pull_request',
        repo: 'product',
        goal: 'business',
        dod: 'HELLO.md exists and contains the word hello',
        params: null,
      },
      text: 'text',
    });
  });
  it('keeps colons in values and reads params as JSON', () => {
    const body = buildFrontMatter({ type: 'reddit_draft', dod: 'a: b', params: { thread: 'x' } });
    const r = parseFrontMatter(body);
    expect(r.ok && r.value.dod).toBe('a: b');
    expect(r.ok && r.value.params).toEqual({ thread: 'x' });
  });
  it.each([
    ['no block', 'hello'],
    ['no end', '---\ntype: x'],
    ['missing dod', '---\ntype: x\ngoal: business\n---'],
    ['unknown key', '---\ntype: x\ngoal: business\ndod: d\nfoo: 1\n---'],
    ['bad params', '---\ntype: x\ngoal: business\ndod: d\nparams: {nope\n---'],
  ])('rejects %s', (_n, body) => {
    expect(parseFrontMatter(body).ok).toBe(false);
  });
});
