import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stub of the Cloudflare D1 query API for tests. It answers the platform's queries over an
 * in-memory events and waitlist table per database ID.
 */
export class FakeD1 {
  readonly dbs = new Map<
    string,
    { events: Record<string, unknown>[]; waitlist: Record<string, unknown>[] }
  >();
  readonly queries: { db: string; sql: string; params: unknown[] }[] = [];
  private server?: Server;
  apiUrl = '';

  db(id: string) {
    if (!this.dbs.has(id)) this.dbs.set(id, { events: [], waitlist: [] });
    return this.dbs.get(id)!;
  }

  addEvent(dbId: string, e: Partial<Record<string, unknown>> & { name: string }) {
    const t = this.db(dbId).events;
    t.push({
      id: t.length + 1,
      email_hash: null,
      value: null,
      utm_source: '',
      utm_medium: '',
      utm_campaign: '',
      utm_content: '',
      created_at: '2026-12-01T09:00:00.000Z',
      ...e,
    });
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const m = /\/d1\/database\/([^/]+)\/query$/.exec(req.url ?? '');
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          sql: string;
          params: unknown[];
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        if (!m)
          return res.end(JSON.stringify({ success: false, errors: [{ message: 'bad path' }] }));
        this.queries.push({ db: m[1], sql: body.sql, params: body.params });
        const db = this.db(m[1]);
        let results: Record<string, unknown>[] = [];
        if (/from events where id > \?/.test(body.sql)) {
          const limit = Number(/limit (\d+)/.exec(body.sql)?.[1] ?? 1000);
          results = db.events.filter((e) => Number(e.id) > Number(body.params[0])).slice(0, limit);
        } else if (/from events/.test(body.sql)) results = db.events;
        else if (/from waitlist/.test(body.sql)) results = db.waitlist;
        res.end(JSON.stringify({ success: true, result: [{ success: true, results }] }));
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    this.apiUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    if (this.server) await new Promise<void>((r) => this.server!.close(() => r()));
  }
}
