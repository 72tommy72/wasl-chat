export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Template name, for logs and metrics (never log the body: it can contain tokens). */
  template: string;
}

/** Delivers an email. Implementations: log (development), memory (tests), smtp (production). */
export interface MailTransport {
  readonly name: string;
  send(mail: OutgoingMail, from: string): Promise<void>;
}

/** DI token of the active MailTransport. */
export const MAIL_TRANSPORT = Symbol('MAIL_TRANSPORT');
