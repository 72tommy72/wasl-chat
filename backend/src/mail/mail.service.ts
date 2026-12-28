import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';

import type { EnvironmentVariables } from '../config/env.validation';
import { MAIL_TRANSPORT, type MailTransport, type OutgoingMail } from './mail.types';

/** Sends email through the configured transport. Used by the email job worker. */
@Injectable()
export class MailService {
  private readonly from: string;

  constructor(
    @Inject(MAIL_TRANSPORT) private readonly transport: MailTransport,
    config: ConfigService<EnvironmentVariables, true>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(MailService.name);
    this.from = config.get('MAIL_FROM', { infer: true });
  }

  async send(mail: OutgoingMail): Promise<void> {
    await this.transport.send(mail, this.from);
    this.logger.info({ template: mail.template, transport: this.transport.name }, 'Email sent');
  }
}
