import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface QueuedResponse {
  purpose: string;
  ticket_type?: string;
  /** Content returned as the message text. An object is JSON-encoded. */
  content?: string | object;
  /** Return this HTTP status with an error body instead. */
  error?: number;
  usage?: { prompt?: number; cached?: number; completion?: number; reasoning?: number };
  provider?: string;
  /** Delay before answering, in ms. */
  delayMs?: number;
}

export interface RecordedRequest {
  body: Record<string, unknown>;
  headers: IncomingHttpHeaders;
  purpose: string;
  ticket_type: string;
}

/** FakeLlm: an HTTP server standing in for OpenRouter. Point LLM_UPSTREAM_URL (or upstreamUrl) at `url`. */
export class FakeLlm {
  readonly requests: RecordedRequest[] = [];
  private readonly queue: QueuedResponse[] = [];
  /** Content returned for a purpose when nothing is queued for it (instead of {}). */
  readonly defaults: Record<string, string | object> = {};
  /** Answers a request before the queue is consulted; return undefined to fall through. */
  respond?: (req: RecordedRequest) => QueuedResponse | undefined;
  private server?: Server;
  url = '';

  /** Queues a response for the next request with this purpose (and ticket_type, when given). */
  enqueue(...items: QueuedResponse[]): this {
    this.queue.push(...items);
    return this;
  }

  pending(): number {
    return this.queue.length;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const purpose = String(req.headers['x-platform-purpose'] ?? '');
        const ticket_type = String(req.headers['x-platform-ticket-type'] ?? '');
        const recorded = { body, headers: req.headers, purpose, ticket_type };
        this.requests.push(recorded);
        let item = this.respond?.(recorded);
        if (!item) {
          const i = this.queue.findIndex(
            (q) =>
              q.purpose === purpose &&
              (q.ticket_type === undefined || q.ticket_type === ticket_type),
          );
          item = i >= 0 ? this.queue.splice(i, 1)[0] : undefined;
        }
        if (item?.delayMs) await new Promise((r) => setTimeout(r, item.delayMs));
        if (item?.error) {
          res.writeHead(item.error, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'fake error', code: item.error } }));
          return;
        }
        const fallback = item ? undefined : this.defaults[purpose];
        const chosen = item?.content ?? fallback;
        const content =
          chosen === undefined
            ? '{}'
            : typeof chosen === 'string'
              ? chosen
              : JSON.stringify(chosen);
        const u = item?.usage ?? {};
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'gen-fake',
            provider:
              item?.provider ??
              (body.provider as { order?: string[] } | undefined)?.order?.[0] ??
              'fake',
            choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: (u.prompt ?? 100) + (u.cached ?? 0),
              completion_tokens: (u.completion ?? 20) + (u.reasoning ?? 0),
              prompt_tokens_details: { cached_tokens: u.cached ?? 0 },
              completion_tokens_details: { reasoning_tokens: u.reasoning ?? 0 },
            },
          }),
        );
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/v1/chat/completions`;
    return this;
  }

  async stop(): Promise<void> {
    if (this.server) await new Promise<void>((r) => this.server!.close(() => r()));
  }
}
