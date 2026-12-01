import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runL1 } from '../../src/review/l1.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { openCeilings, startProxy, type ProxyHarness } from '../helpers/llm.js';
import { artifactFor, pass, reviewDeps, target } from '../helpers/review.js';

describe('L1 checker', () => {
  let d: TestDeps;
  let p: ProxyHarness;
  beforeEach(async () => {
    d = await makeDeps();
    p = await startProxy(d);
    await openCeilings(d);
  });
  afterEach(async () => {
    await p.stop();
    await d.testDb.drop();
  });

  const reviews = async () => (await d.db.query("select * from reviews where level = 'L1'")).rows;

  it('(L1): author vendor openai → haiku-5.5; the prompt names no author', async () => {
    const rd = reviewDeps(d, p);
    const a = await artifactFor(d, rd, { author_vendor: 'openai', author_model: 'seat:codex' });
    p.fake.enqueue({ purpose: 'l1', content: pass() });
    const r = await runL1(rd, await target(d, a));
    expect(r).toMatchObject({
      verdict: 'pass',
      reviewer: 'haiku-5.5',
      reviewerVendor: 'anthropic',
    });
    const row = (await reviews())[0];
    expect(row).toMatchObject({
      reviewer: 'haiku-5.5',
      reviewer_vendor: 'anthropic',
      verdict: 'pass',
      confidence: 'high',
      artifact_sha256: a.sha256,
    });
    const prompt = (p.fake.requests[0].body.messages as { content: string }[])[0].content;
    expect(prompt).toContain('+hello');
    for (const word of ['codex', 'seat:', 'engineer', 'openai'])
      expect(prompt.toLowerCase()).not.toContain(word);
    expect(p.fake.requests[0].body.reasoning).toEqual({ effort: 'low' });
  });

  it('invalid JSON twice records fail checker_output_invalid', async () => {
    const rd = reviewDeps(d, p);
    const a = await artifactFor(d, rd);
    p.fake.enqueue(
      { purpose: 'l1', content: 'not json' },
      { purpose: 'l1', content: '{"verdict": "maybe"}' },
    );
    const r = await runL1(rd, await target(d, a));
    expect(r).toMatchObject({ verdict: 'fail', reasons: ['checker_output_invalid'] });
    expect(p.fake.requests).toHaveLength(2);
    expect((await reviews())[0]).toMatchObject({
      verdict: 'fail',
      reasons: ['checker_output_invalid'],
    });
  });

  it('low confidence calls once more at medium and uses that result', async () => {
    const rd = reviewDeps(d, p);
    const a = await artifactFor(d, rd);
    p.fake.enqueue(
      { purpose: 'l1', content: pass({ confidence: 'low' }) },
      {
        purpose: 'l1',
        content: { verdict: 'fail', reasons: ['bug on line 1'], confidence: 'high' },
      },
    );
    const r = await runL1(rd, await target(d, a));
    expect(r).toMatchObject({ verdict: 'fail', reasons: ['bug on line 1'] });
    expect(p.fake.requests.map((x) => (x.body.reasoning as { effort: string }).effort)).toEqual([
      'low',
      'medium',
    ]);
  });

  it('an artifact longer than review_max_chars fails artifact_too_large without a call', async () => {
    const rd = reviewDeps(d, p);
    const a = await artifactFor(d, rd, { content: 'x'.repeat(60_001) });
    expect(await runL1(rd, await target(d, a))).toMatchObject({
      verdict: 'fail',
      reasons: ['artifact_too_large'],
    });
    expect(p.fake.requests).toHaveLength(0);
  });

  it('no eligible reviewer fails no_eligible_reviewer', async () => {
    const rd = reviewDeps(d, p);
    // reddit data excludes deepseek; luna is openai (the author), haiku is anthropic → haiku. Make the author anthropic and data reddit:
    const a = await artifactFor(d, rd, { author_vendor: 'anthropic' });
    p.fake.enqueue({ purpose: 'l1', content: pass() });
    expect((await runL1(rd, await target(d, a, { dataClass: 'reddit' }))).reviewer).toBe(
      'gpt-6-luna',
    );
    d.config.catalog().roles.l1_order = ['haiku-5.5', 'deepseek-v4.1-flash'];
    expect(await runL1(rd, await target(d, a, { dataClass: 'reddit' }))).toMatchObject({
      verdict: 'fail',
      reasons: ['no_eligible_reviewer'],
    });
  });
});
