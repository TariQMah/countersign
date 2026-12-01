import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A stub Telegram Bot API for tests: records sendMessage calls and serves queued updates. */
export class FakeTelegram {
  readonly sent: { chat_id: string; text: string }[] = [];
  private updates: {
    update_id: number;
    message: { chat: { id: number | string }; text: string };
  }[] = [];
  private nextId = 1;
  private server?: Server;
  url = '';

  /** Queues an incoming message from a chat. */
  message(chatId: string | number, text: string): this {
    this.updates.push({ update_id: this.nextId++, message: { chat: { id: chatId }, text } });
    return this;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const method = (req.url ?? '').split('/').pop();
        res.writeHead(200, { 'content-type': 'application/json' });
        if (method === 'sendMessage') {
          this.sent.push({ chat_id: String(body.chat_id), text: body.text });
          res.end(JSON.stringify({ ok: true, result: { message_id: this.sent.length } }));
        } else if (method === 'getUpdates') {
          const offset = Number(body.offset ?? 0);
          res.end(
            JSON.stringify({ ok: true, result: this.updates.filter((u) => u.update_id >= offset) }),
          );
        } else {
          res.end(JSON.stringify({ ok: false, description: 'unknown method' }));
        }
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    if (this.server) await new Promise<void>((r) => this.server!.close(() => r()));
  }
}
