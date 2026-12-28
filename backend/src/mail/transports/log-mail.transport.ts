import type { PinoLogger } from 'nestjs-pino';

import type { MailTransport, OutgoingMail } from '../mail.types';

/**
 * Development transport: writes emails to the log instead of sending them. The recipient (an
 * email address is personal data) and the body (it contains single-use verification and reset
 * links) are logged only when `includeDetails` is set, i.e. outside production.
 */
export class LogMailTransport implements MailTransport {
  readonly name = 'log';

  constructor(
    private readonly logger: PinoLogger,
    private readonly includeDetails: boolean,
  ) {}

  send(mail: OutgoingMail, from: string): Promise<void> {
    this.logger.info(
      {
        mail: {
          from,
          subject: mail.subject,
          template: mail.template,
          ...(this.includeDetails ? { to: mail.to, text: mail.text } : {}),
        },
      },
      'Email not sent (MAIL_TRANSPORT=log)',
    );
    return Promise.resolve();
  }
}
