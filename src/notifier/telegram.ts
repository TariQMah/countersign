import type { Deps } from '../cli/deps.js';
import { log } from '../log.js';
import { handleCommand } from './commands.js';

export const TELEGRAM_API = 'https://api.telegram.org';
export const MAX_PART = 4000;

export interface TelegramOptions {
  token: string;
  ownerChatId: string;
  /** Replaces the Telegram API URL in tests (TELEGRAM_API_URL). */
  apiUrl?: string;
  fetch?: typeof fetch;
}

/** Splits text into parts of at most `max` characters, preferring line breaks. */
export function splitMessage(text: string, max = MAX_PART): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  parts.push(rest);
  return parts;
}

export class Telegram {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private offset = 0;

  constructor(private readonly opts: TelegramOptions) {
    this.base = `${(opts.apiUrl ?? TELEGRAM_API).replace(/\/+$/, '')}/bot${opts.token}`;
    this.fetchFn = opts.fetch ?? fetch;
  }

  private async call<T>(method: string, body: unknown, timeoutMs = 30_000): Promise<T> {
    const res = await this.fetchFn(`${this.base}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!data.ok) throw new Error(`telegram ${method} failed: ${data.description ?? res.status}`);
    return data.result;
  }

  async send(text: string): Promise<void> {
    for (const part of splitMessage(text))
      await this.call('sendMessage', { chat_id: this.opts.ownerChatId, text: part });
  }

  /** One long poll. Returns the texts of new messages from the owner's chat only. */
  async poll(timeoutSeconds = 50): Promise<string[]> {
    const updates = await this.call<
      { update_id: number; message?: { chat: { id: number | string }; text?: string } }[]
    >(
      'getUpdates',
      { offset: this.offset, timeout: timeoutSeconds, allowed_updates: ['message'] },
      (timeoutSeconds + 10) * 1000,
    );
    const texts: string[] = [];
    for (const u of updates) {
      this.offset = Math.max(this.offset, u.update_id + 1);
      if (!u.message?.text) continue;
      if (String(u.message.chat.id) !== String(this.opts.ownerChatId)) continue;
      texts.push(u.message.text);
    }
    return texts;
  }
}

/** Sends every unsent notification, oldest first, as `[<kind>] <body>`, then sets sent_at. */
export async function sendPending(deps: Deps, tg: Telegram): Promise<number> {
  const rows = await deps.db.query<{ id: string; kind: string; body: string }>(
    'select id, kind, body from notifications where sent_at is null order by created_at, id',
  );
  let n = 0;
  for (const r of rows.rows) {
    await tg.send(`[${r.kind}] ${r.body}`);
    await deps.db.query('update notifications set sent_at = $2 where id = $1', [
      r.id,
      deps.clock(),
    ]);
    n++;
  }
  return n;
}

/** One poll and one reply per owner command. Messages from other chats get no reply. */
export async function pollOnce(deps: Deps, tg: Telegram, timeoutSeconds = 50): Promise<number> {
  const texts = await tg.poll(timeoutSeconds);
  for (const t of texts) await tg.send(await handleCommand(deps, t));
  return texts.length;
}

/** The notifier service: a send loop every 5 seconds and a long-poll loop. */
export async function runNotifier(deps: Deps, tg: Telegram, signal: AbortSignal): Promise<void> {
  const sendLoop = (async () => {
    while (!signal.aborted) {
      try {
        await sendPending(deps, tg);
      } catch (e) {
        log.error({ err: (e as Error).message }, 'notification send failed');
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
  })();
  const pollLoop = (async () => {
    while (!signal.aborted) {
      try {
        await pollOnce(deps, tg);
      } catch (e) {
        log.warn({ err: (e as Error).message }, 'telegram poll failed');
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  })();
  await Promise.all([sendLoop, pollLoop]);
}
