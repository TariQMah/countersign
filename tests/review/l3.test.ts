import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runL1 } from '../../src/review/l1.js';
import { runL3, runPremortem, stripIdentity } from '../../src/review/l3.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { openCeilings, startProxy, type ProxyHarness } from '../helpers/llm.js';
import { artifactFor, l3pass, pass, reviewDeps, target } from '../helpers/review.js';

describe('L3 review and pre-mortem', () => {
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

  it('author vendor openai → L1 on haiku-5.5 and L3 on gemini-4-neon; google → L3 on gpt-6.1-sol', async () => {
    const rd = reviewDeps(d, p);
    const a = await artifactFor(d, rd, { author_vendor: 'openai' });
    p.fake.enqueue({ purpose: 'l1', content: pass() }, { purpose: 'l3', content: l3pass() });
    expect((await runL1(rd, await target(d, a))).reviewer).toBe('haiku-5.5');
    const l3 = await runL3(rd, await target(d, a));
    expect(l3).toMatchObject({
      verdict: 'pass',
      reviewer: 'gemini-4-neon',
      reviewerVendor: 'google',
    });
    expect(p.fake.requests[1].body.reasoning).toEqual({ effort: 'high' });

    const g = await artifactFor(d, rd, {
      author_vendor: 'google',
      content: 'diff --git a/y b/y\n+y\n',
    });
    p.fake.enqueue({ purpose: 'l3', content: l3pass() });
    expect((await runL3(rd, await target(d, g))).reviewer).toBe('gpt-6.1-sol');
    const rows = (
      await d.db.query("select reviewer from reviews where level = 'L3' order by created_at")
    ).rows;
    expect(rows.map((r) => r.reviewer)).toEqual(['gemini-4-neon', 'gpt-6.1-sol']);
  });

  it('L3 needs exactly 3 failure modes; invalid twice records checker_output_invalid', async () => {
    const rd = reviewDeps(d, p);
    const a = await artifactFor(d, rd);
    p.fake.enqueue(
      {
        purpose: 'l3',
        content: {
          verdict: 'pass',
          reasons: [],
          failure_modes: [{ what: 'a', likelihood: 'low' }],
        },
      },
      { purpose: 'l3', content: 'x' },
    );
    expect(await runL3(rd, await target(d, a))).toMatchObject({
      verdict: 'fail',
      reasons: ['checker_output_invalid'],
    });
  });

  it('stripIdentity removes author lines and replaces agent, seat, model and vendor names', () => {
    const text = [
      'Author: someone',
      'model: gpt-6.1-sol',
      'From: the growth agent',
      'The engineer used codex on OpenAI and gemini-4-neon (google) wrote this.',
      'Agents like chief or growth; models deepseek-v4.1-flash and haiku-5.5.',
      'Engineering and growthy words stay.',
    ].join('\n');
    expect(stripIdentity(d.config, text)).toBe(
      [
        'The [redacted] used [redacted] on [redacted] and [redacted] ([redacted]) wrote this.',
        'Agents like [redacted] or [redacted]; models [redacted] and [redacted].',
        'Engineering and growthy words stay.',
      ].join('\n'),
    );
  });

  it('the L3 prompt has identities stripped', async () => {
    const rd = reviewDeps(d, p);
    const a = await artifactFor(d, rd, {
      content: 'diff --git a/x b/x\n+// written by engineer on codex\nmodel: gpt-6.1-sol\n',
    });
    p.fake.enqueue({ purpose: 'l3', content: l3pass() });
    await runL3(rd, await target(d, a));
    const prompt = (p.fake.requests[0].body.messages as { content: string }[])[0].content;
    expect(prompt).toContain('+// written by [redacted] on [redacted]');
    expect(prompt).not.toContain('gpt-6.1-sol');
  });

  it('runPremortem uses the first l3_order model at premortem_effort, purpose premortem', async () => {
    p.fake.enqueue({
      purpose: 'premortem',
      content: {
        failure_modes: [
          { what: 'nobody pays', likelihood: 'high' },
          { what: 'costs grow', likelihood: 'medium' },
          { what: 'churn', likelihood: 'low' },
        ],
        kill_criteria: ['no deposit in 30 days'],
      },
    });
    const r = await runPremortem(
      { db: d.db, config: d.config, clock: d.clock, llm: p.llm },
      'demo',
      'Raise prices by 30%. Proposed by the owner via chief.',
    );
    expect(r?.kill_criteria).toEqual(['no deposit in 30 days']);
    const req = p.fake.requests[0];
    expect(req.body.model).toBe('google/gemini-4-neon');
    expect(req.body.reasoning).toEqual({ effort: 'high' });
    expect(req.purpose).toBe('premortem');
    const prompt = (req.body.messages as { content: string }[])[0].content;
    expect(prompt).not.toContain('chief');
  });
});
