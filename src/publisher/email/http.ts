import { PlatformError } from '../../errors.js';
import type { EmailMessage, EmailSender } from './port.js';

/**
 * Sends through Resend's HTTP API (docs/adr/0006-email-through-resend.md).
 * POST /emails with a bearer key.
 */
export class HttpEmailSender implements EmailSender {
  constructor(private readonly o: { apiKey: string; baseUrl?: string; fetch?: typeof fetch }) {}

  async send(m: EmailMessage): Promise<void> {
    const base = (this.o.baseUrl ?? 'https://api.resend.com').replace(/\/+$/, '');
    const res = await (this.o.fetch ?? fetch)(`${base}/emails`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.o.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: m.from,
        to: [m.to],
        subject: m.subject,
        text: m.text,
        headers: m.headers,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new PlatformError('email_send_failed', `HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
  }
}
