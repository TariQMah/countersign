import type { EmailMessage, EmailSender } from '../publisher/email/port.js';

/** Records every message it is asked to send. */
export class FakeEmailSender implements EmailSender {
  readonly messages: EmailMessage[] = [];
  /** Addresses whose sends throw. */
  readonly failFor = new Set<string>();

  async send(m: EmailMessage): Promise<void> {
    if (this.failFor.has(m.to)) throw new Error(`fake send failure for ${m.to}`);
    this.messages.push(m);
  }
}
