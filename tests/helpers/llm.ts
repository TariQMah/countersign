import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { llmClient, type LlmClient } from '../../src/llmproxy/client.js';
import { buildLlmProxy, type CompleteRequest } from '../../src/llmproxy/service.js';
import { FakeLlm } from '../../src/testing/fake-llm.js';
import type { TestDeps } from './deps.js';

export interface ProxyHarness {
  fake: FakeLlm;
  app: FastifyInstance;
  url: string;
  llm: LlmClient;
  stop(): Promise<void>;
}

/** Starts FakeLlm and an llm-proxy wired to it, both on random local ports. */
export async function startProxy(d: TestDeps): Promise<ProxyHarness> {
  const fake = await new FakeLlm().start();
  const app = buildLlmProxy({
    db: d.db,
    config: d.config,
    clock: d.clock,
    apiKey: 'test-key',
    upstreamUrl: fake.url,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    fake,
    app,
    url,
    llm: llmClient(url),
    async stop() {
      await app.close();
      await fake.stop();
    },
  };
}

/** Sets generous ceilings on every level so tests that are not about ceilings are not refused. */
export async function openCeilings(d: TestDeps, musd = 1_000_000_000): Promise<void> {
  await d.db.query('update businesses set monthly_ceiling_musd = $1', [musd]);
  await d.db.query('update teams set monthly_ceiling_musd = $1', [musd]);
  await d.db.query('update agents set monthly_ceiling_musd = $1', [musd]);
}

export function req(over: Partial<CompleteRequest> = {}): CompleteRequest {
  return {
    business: 'demo',
    actor: 'growth',
    purpose: 'work',
    model: 'gpt-6.1-terra',
    effort: 'low',
    data_class: 'none',
    messages: [{ role: 'user', content: 'hello' }],
    max_output_tokens: 100,
    session_id: 's1',
    ...over,
  };
}
