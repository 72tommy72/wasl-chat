import { createTransport, type Transporter } from 'nodemailer';

import type { MailTransport, OutgoingMail } from '../mail.types';

/** Anything shaped like an email address, as SMTP servers quote them in replies. */
const ADDRESS = /[^\s<>()[\]",;:@]+@[^\s<>()[\]",;:@]+/g;

/**
 * A failed delivery, as logged and retried by the mail job. SMTP replies often quote the
 * recipient ("550 5.1.1 <name@example.com>: Recipient address rejected"); addresses are personal
 * data, so they are removed from the message. The SMTP code stays for diagnosis.
 */
export class MailDeliveryError extends Error {
  override readonly name = 'MailDeliveryError';

  constructor(
    message: string,
    readonly code: string | undefined,
    readonly responseCode: number | undefined,
  ) {
    super(message.replace(ADDRESS, '<address>'));
  }

  static from(error: unknown): MailDeliveryError {
    const details = (typeof error === 'object' && error !== null ? error : {}) as {
      message?: unknown;
      code?: unknown;
      responseCode?: unknown;
    };
    return new MailDeliveryError(
      typeof details.message === 'string' ? details.message : 'Email delivery failed',
      typeof details.code === 'string' ? details.code : undefined,
      typeof details.responseCode === 'number' ? details.responseCode : undefined,
    );
  }
}

/**
 * Production transport: SMTP via nodemailer. Connection options come from the URL, e.g.
 * `smtps://user:pass@smtp.example.com:465?pool=true` for pooled connections.
 */
export class SmtpMailTransport implements MailTransport {
  readonly name = 'smtp';
  private readonly transporter: Transporter;

  constructor(smtpUrl: string) {
    this.transporter = createTransport(smtpUrl);
  }

  async send(mail: OutgoingMail, from: string): Promise<void> {
    try {
      await this.transporter.sendMail({
        from,
        to: mail.to,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
    } catch (error: unknown) {
      throw MailDeliveryError.from(error);
    }
  }

  close(): void {
    this.transporter.close();
  }
}
