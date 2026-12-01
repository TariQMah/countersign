import { PlatformError } from '../errors.js';
import type { CompleteRequest, CompleteResponse } from './service.js';

export type { CompleteRequest, CompleteResponse };

/** The only function other code uses to reach a model: POST <LLM_PROXY_URL>/v1/complete. */
export async function complete(
  request: CompleteRequest,
  opts: { baseUrl?: string; fetch?: typeof fetch } = {},
): Promise<CompleteResponse> {
  const base = (opts.baseUrl ?? process.env.LLM_PROXY_URL ?? 'http://llm-proxy:8080').replace(
    /\/+$/,
    '',
  );
  const res = await (opts.fetch ?? fetch)(`${base}/v1/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof body.error === 'string' ? body.error : `http_${res.status}`;
    throw new PlatformError(code, typeof body.detail === 'string' ? body.detail : code);
  }
  return body as unknown as CompleteResponse;
}

/** A complete() bound to one proxy URL, passed to code that makes model calls. */
export type LlmClient = (request: CompleteRequest) => Promise<CompleteResponse>;

export function llmClient(baseUrl?: string): LlmClient {
  return (r) => complete(r, { baseUrl });
}
