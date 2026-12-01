import type { Store, Utm } from './store.js';

/** The email pattern, anchored. */
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export interface Env {
  PRICING_OPTIONS: string[];
  UNSUBSCRIBE_HMAC_KEY: string;
  now: () => string;
}

export interface Reply {
  status: number;
  body: unknown;
  html?: string;
}

const ok = (): Reply => ({ status: 200, body: { ok: true } });
const bad = (detail: string): Reply => ({ status: 400, body: { error: 'bad_request', detail } });

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Lowercase hex SHA-256 of the trimmed, lowercased address. */
export async function emailHash(email: string): Promise<string> {
  return hex(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase())),
  );
}

/** Hex HMAC-SHA256 of the email hash under the unsubscribe key. */
export async function unsubscribeSignature(key: string, hash: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(hash)));
}

function utmOf(v: unknown): Utm {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof o[k] === 'string' ? (o[k] as string).slice(0, 100) : '');
  return {
    utm_source: s('utm_source'),
    utm_medium: s('utm_medium'),
    utm_campaign: s('utm_campaign'),
    utm_content: s('utm_content'),
  };
}

function normalise(email: unknown): string | null {
  if (typeof email !== 'string') return null;
  const e = email.trim().toLowerCase();
  if (e.length > 254 || !EMAIL.test(e)) return null;
  return e;
}

/** POST /api/event {name, utm}: page_view or deposit_click. */
export async function postEvent(
  store: Store,
  env: Env,
  body: Record<string, unknown>,
): Promise<Reply> {
  if (body.name !== 'page_view' && body.name !== 'deposit_click')
    return bad('name must be page_view or deposit_click');
  await store.insertEvent({
    name: body.name,
    email_hash: null,
    value: null,
    ...utmOf(body.utm),
    created_at: env.now(),
  });
  return ok();
}

/** POST /api/waitlist {email, optin, utm, website}. The website field is a honeypot only bots fill. */
export async function postWaitlist(
  store: Store,
  env: Env,
  body: Record<string, unknown>,
): Promise<Reply> {
  if (typeof body.website === 'string' && body.website !== '') return ok();
  const email = normalise(body.email);
  if (!email) return bad('invalid email');
  const hash = await emailHash(email);
  const utm = utmOf(body.utm);
  const now = env.now();
  const inserted = await store.insertIfAbsent({
    email,
    email_hash: hash,
    optin: body.optin === true || body.optin === 1 ? 1 : 0,
    pricing_option: null,
    ...utm,
    created_at: now,
    unsubscribed_at: null,
  });
  if (inserted)
    await store.insertEvent({
      name: 'signup',
      email_hash: hash,
      value: null,
      ...utm,
      created_at: now,
    });
  return ok();
}

/** POST /api/pricing {email, option}. Counts a pricing_answer only the first time. */
export async function postPricing(
  store: Store,
  env: Env,
  body: Record<string, unknown>,
): Promise<Reply> {
  const email = normalise(body.email);
  if (!email || typeof body.option !== 'string' || !env.PRICING_OPTIONS.includes(body.option))
    return bad('invalid option or email');
  const row = await store.getByEmail(email);
  if (!row) return bad('not on the waitlist');
  const first = row.pricing_option === null;
  await store.setPricing(email, body.option);
  if (first)
    await store.insertEvent({
      name: 'pricing_answer',
      email_hash: row.email_hash,
      value: body.option,
      utm_source: row.utm_source ?? '',
      utm_medium: row.utm_medium ?? '',
      utm_campaign: row.utm_campaign ?? '',
      utm_content: row.utm_content ?? '',
      created_at: env.now(),
    });
  return ok();
}

/** GET /u?e=<email_hash>&s=<signature>. */
export async function getUnsubscribe(
  store: Store,
  env: Env,
  params: URLSearchParams,
): Promise<Reply> {
  const hash = params.get('e') ?? '';
  const sig = params.get('s') ?? '';
  if (
    !/^[0-9a-f]{64}$/.test(hash) ||
    sig !== (await unsubscribeSignature(env.UNSUBSCRIBE_HMAC_KEY, hash))
  )
    return {
      status: 400,
      body: { error: 'bad_signature' },
      html: '<!doctype html><title>Unsubscribe</title><p>This link is not valid.</p>',
    };
  const row = await store.getByHash(hash);
  const now = env.now();
  await store.setUnsubscribed(hash, now);
  await store.insertEvent({
    name: 'unsubscribe',
    email_hash: hash,
    value: null,
    utm_source: row?.utm_source ?? '',
    utm_medium: row?.utm_medium ?? '',
    utm_campaign: row?.utm_campaign ?? '',
    utm_content: row?.utm_content ?? '',
    created_at: now,
  });
  return {
    status: 200,
    body: { ok: true },
    html: '<!doctype html><meta charset="utf-8"><title>Unsubscribed</title><p>You are unsubscribed.</p>',
  };
}
