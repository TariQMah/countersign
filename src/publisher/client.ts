import { PlatformError } from '../errors.js';
import type { PublishRequest, PublishResult } from './types.js';

export type { PublishRequest, PublishResult };

/** The publisher client: the only way other services ask for an action with an outside effect. */
export interface PublisherClient {
  publish(req: PublishRequest): Promise<PublishResult>;
  decide(
    approvalId: string,
    decision: 'approved' | 'denied',
  ): Promise<{ approval_id: string; decision: string; result: unknown }>;
  post<T>(path: string, body: unknown): Promise<T>;
}

export function publisherClient(
  baseUrl = process.env.PUBLISHER_URL ?? 'http://publisher:8081',
  fetchFn: typeof fetch = fetch,
): PublisherClient {
  const base = baseUrl.replace(/\/+$/, '');
  async function post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetchFn(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok)
      throw new PlatformError(
        String(data.error ?? `http_${res.status}`),
        String(data.detail ?? data.error ?? res.status),
      );
    return data as T;
  }
  return {
    publish: (req) => post<PublishResult>('/v1/publish', req),
    decide: (id, decision) => post(`/v1/approvals/${encodeURIComponent(id)}/decide`, { decision }),
    post,
  };
}
