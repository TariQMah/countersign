// The waitlist Cloudflare Worker. Static assets (public/index.html) are served by the
// platform; this script answers the API routes and the unsubscribe link.
import {
  getUnsubscribe,
  postEvent,
  postPricing,
  postWaitlist,
  type Env,
  type Reply,
} from './handlers.js';
import { D1Store, type D1Database } from './store.js';

interface WorkerEnv {
  DB: D1Database;
  PRICING_OPTIONS: string;
  UNSUBSCRIBE_HMAC_KEY: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
}

function respond(r: Reply): Response {
  if (r.html !== undefined)
    return new Response(r.html, {
      status: r.status,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  return new Response(JSON.stringify(r.body), {
    status: r.status,
    headers: { 'content-type': 'application/json' },
  });
}

export default {
  async fetch(request: Request, workerEnv: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const store = new D1Store(workerEnv.DB);
    const env: Env = {
      PRICING_OPTIONS: JSON.parse(workerEnv.PRICING_OPTIONS || '[]'),
      UNSUBSCRIBE_HMAC_KEY: workerEnv.UNSUBSCRIBE_HMAC_KEY,
      now: () => new Date().toISOString(),
    };
    if (request.method === 'GET' && url.pathname === '/u')
      return respond(await getUnsubscribe(store, env, url.searchParams));
    if (request.method === 'POST' && url.pathname.startsWith('/api/')) {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return respond({
          status: 400,
          body: { error: 'bad_request', detail: 'body must be JSON' },
        });
      }
      if (url.pathname === '/api/event') return respond(await postEvent(store, env, body));
      if (url.pathname === '/api/waitlist') return respond(await postWaitlist(store, env, body));
      if (url.pathname === '/api/pricing') return respond(await postPricing(store, env, body));
      return respond({ status: 404, body: { error: 'not_found' } });
    }
    return workerEnv.ASSETS.fetch(request);
  },
};
