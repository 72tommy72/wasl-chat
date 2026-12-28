import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';

import type { EnvironmentVariables } from '../config/env.validation';
import { MailQueue } from './mail.queue';
import { MailService } from './mail.service';
import { MAIL_TRANSPORT, type MailTransport } from './mail.types';
import { LogMailTransport } from './transports/log-mail.transport';
import { MemoryMailTransport } from './transports/memory-mail.transport';
import { SmtpMailTransport } from './transports/smtp-mail.transport';

@Module({
  providers: [
    {
      provide: MAIL_TRANSPORT,
      inject: [ConfigService, PinoLogger],
      useFactory: (
        config: ConfigService<EnvironmentVariables, true>,
        logger: PinoLogger,
      ): MailTransport => {
        logger.setContext('MailTransport');
        switch (config.get('MAIL_TRANSPORT', { infer: true })) {
          case 'smtp':
            // Presence is guaranteed by env validation when MAIL_TRANSPORT=smtp.
            return new SmtpMailTransport(config.get('SMTP_URL', { infer: true }));
          case 'memory':
            return new MemoryMailTransport();
          case 'log':
            return new LogMailTransport(
              logger,
              config.get('NODE_ENV', { infer: true }) !== 'production',
            );
        }
      },
    },
    MailService,
    MailQueue,
  ],
  exports: [MailService, MailQueue, MAIL_TRANSPORT],
})
export class MailModule implements OnApplicationShutdown {
  constructor(@Inject(MAIL_TRANSPORT) private readonly transport: MailTransport) {}

  onApplicationShutdown(): void {
    if (this.transport instanceof SmtpMailTransport) {
      this.transport.close();
    }
  }
}
