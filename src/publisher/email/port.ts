/** The email sending port. */
export interface EmailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  headers: Record<string, string>;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}
