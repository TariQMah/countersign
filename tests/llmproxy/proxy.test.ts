import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { openCeilings, req, startProxy, type ProxyHarness } from '../helpers/llm.js';

describe('llm-proxy', () => {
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

  const post = (body: unknown) =>
    fetch(`${p.url}/v1/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const notifications = async () =>
    (await d.db.query('select kind, dedupe_key from notifications order by created_at')).rows;

  it('GET /healthz', async () => {
    expect(await (await fetch(`${p.url}/healthz`)).json()).toEqual({ ok: true });
  });

  it('returns content, usage, cost and provider, and records the call', async () => {
    p.fake.enqueue({
      purpose: 'work',
      content: 'hi',
      usage: { prompt: 900, cached: 100, completion: 400, reasoning: 100 },
      provider: 'OpenAI',
    });
    const r = await p.llm(req({ ticket_type: 'x', run_id: null }));
    expect(r).toMatchObject({
      content: 'hi',
      parsed: null,
      usage: { in: 900, cached: 100, out: 400, reasoning: 100 },
      provider: 'OpenAI',
    });
    expect(r.cost_musd).toBe(900 + 5 + 2000 + 500);
    const row = (await d.db.query('select * from llm_calls')).rows[0];
    expect(row).toMatchObject({
      actor: 'growth',
      vendor: 'openai',
      provider: 'OpenAI',
      model: 'gpt-6.1-terra',
      ok: true,
      cost_musd: r.cost_musd,
      tokens_in: 900,
      tokens_cached: 100,
      tokens_out: 400,
      tokens_reasoning: 100,
      ticket_type: 'x',
      session_id: 's1',
    });
  });

  it('provider.order is the pin and allow_fallbacks is false; effort, max_tokens and session_id are sent', async () => {
    await p.llm(
      req({
        model: 'gemini-4-neon',
        effort: 'high',
        max_output_tokens: 1500,
        session_id: 'run-123',
      }),
    );
    const body = p.fake.requests[0].body;
    expect(body.provider).toEqual({ order: ['google-vertex'], allow_fallbacks: false });
    expect(body.model).toBe('google/gemini-4-neon');
    expect(body.reasoning).toEqual({ effort: 'high' });
    expect(body.max_tokens).toBe(1500);
    expect(body.session_id).toBe('run-123');
    expect(body.response_format).toBeUndefined();
  });

  it('a response schema is sent strict, and parsed is null unless the content validates', async () => {
    const schema = {
      type: 'object',
      properties: { verdict: { enum: ['pass', 'fail'] } },
      required: ['verdict'],
      additionalProperties: false,
    };
    p.fake.enqueue(
      { purpose: 'work', content: { verdict: 'pass' } },
      { purpose: 'work', content: { verdict: 'maybe' } },
      { purpose: 'work', content: 'not json' },
    );
    expect((await p.llm(req({ response_schema: schema }))).parsed).toEqual({ verdict: 'pass' });
    expect((await p.llm(req({ response_schema: schema }))).parsed).toBeNull();
    expect((await p.llm(req({ response_schema: schema }))).parsed).toBeNull();
    expect(p.fake.requests[0].body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'response', strict: true, schema },
    });
  });

  it('unknown model, business or actor: 422 unknown_reference', async () => {
    for (const over of [{ model: 'nope' }, { business: 'nope' }, { actor: 'nobody' }]) {
      const r = await post(req(over));
      expect(r.status).toBe(422);
      expect(((await r.json()) as any).error).toBe('unknown_reference');
    }
    expect(p.fake.requests).toHaveLength(0);
  });

  it('auditor and system are valid actors with only the business ceiling', async () => {
    await d.db.query('update agents set monthly_ceiling_musd = 0');
    await expect(p.llm(req({ actor: 'system' }))).resolves.toBeTruthy();
    await expect(p.llm(req({ actor: 'auditor' }))).resolves.toBeTruthy();
  });

  it('agent ceiling 1,000 and three calls of 3,500', async () => {
    await d.db.query("update agents set monthly_ceiling_musd = 1000 where slug = 'growth'");
    const u = { prompt: 1000, completion: 500 };
    p.fake.enqueue(
      { purpose: 'work', usage: u },
      { purpose: 'work', usage: u },
      { purpose: 'work', usage: u },
    );
    expect((await p.llm(req())).cost_musd).toBe(3500);
    const second = await post(req());
    expect(second.status).toBe(402);
    expect(((await second.json()) as any).error).toBe('ceiling_reached');
    expect(
      (await d.db.query("select paused from agents where slug = 'growth'")).rows[0].paused,
    ).toBe(true);
    expect((await notifications()).filter((n) => n.kind === 'ceiling')).toHaveLength(1);
    const third = await post(req());
    expect(third.status).toBe(403);
    expect(((await third.json()) as any).error).toBe('paused');
    expect(p.fake.requests).toHaveLength(1);
  });

  it('a ceiling of 0 refuses every call', async () => {
    await d.db.query('update businesses set monthly_ceiling_musd = 0');
    expect((await post(req())).status).toBe(402);
  });

  it('agent ceiling 10,000, calls of 8,500 then 500 give exactly one warn80', async () => {
    await d.db.query("update agents set monthly_ceiling_musd = 10000 where slug = 'growth'");
    p.fake.enqueue(
      { purpose: 'work', usage: { prompt: 1000, completion: 1500 } },
      { purpose: 'work', usage: { prompt: 500, completion: 0 } },
    );
    expect((await p.llm(req())).cost_musd).toBe(8500);
    expect((await p.llm(req())).cost_musd).toBe(500);
    const warn = (await notifications()).filter((n) => n.dedupe_key?.startsWith('warn80:'));
    expect(warn).toHaveLength(1);
    expect(warn[0].dedupe_key).toMatch(/^warn80:agent:[0-9a-f-]{36}:2026-12$/);
  });

  it('upstream 500 gives 503 provider_error, one failed row and exactly one upstream request', async () => {
    p.fake.enqueue({ purpose: 'work', error: 500 });
    const r = await post(req());
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).error).toBe('provider_error');
    const rows = (await d.db.query('select ok, cost_musd, tokens_in from llm_calls')).rows;
    expect(rows).toEqual([{ ok: false, cost_musd: 0, tokens_in: 0 }]);
    expect(p.fake.requests).toHaveLength(1);
  });

  it('upstream 429 is also a provider_error', async () => {
    p.fake.enqueue({ purpose: 'work', error: 429 });
    expect((await post(req())).status).toBe(503);
  });

  it('data_class reddit with deepseek-v4.1-flash is refused without an upstream request', async () => {
    const r = await post(req({ model: 'deepseek-v4.1-flash', data_class: 'reddit' }));
    expect(r.status).toBe(422);
    expect(((await r.json()) as any).error).toBe('data_class_refused');
    expect(p.fake.requests).toHaveLength(0);
  });

  it('a paused team refuses its agents', async () => {
    await d.db.query("update teams set paused = true where slug = 'market'");
    expect((await post(req())).status).toBe(403);
  });
});
