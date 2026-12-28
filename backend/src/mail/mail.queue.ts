import { Injectable, type OnModuleInit } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { JobQueues } from '../jobs/job-queues.service';
import { JobHandlers } from '../jobs/job-workers.service';
import { MailService } from './mail.service';
import type { OutgoingMail } from './mail.types';

/**
 * Hands emails off without making the HTTP request wait for SMTP: a durable `email` job,
 * retried with backoff (5 attempts) if delivery fails. If Redis is unreachable, the email is
 * sent in-process instead, so it is not lost — just not retried.
 *
 * Callers depend only on `enqueue()`, which never waits. That is also what keeps timing uniform
 * for enumeration-sensitive endpoints (register/forgot-password respond before anything is sent).
 */
@Injectable()
export class MailQueue implements OnModuleInit {
  constructor(
    private readonly mail: MailService,
    private readonly queues: JobQueues,
    private readonly handlers: JobHandlers,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(MailQueue.name);
  }

  onModuleInit(): void {
    this.handlers.register('email', 'send', (mail) => this.mail.send(mail));
  }

  enqueue(mail: OutgoingMail): void {
    void this.queues.add('email', 'send', mail).then((queued) => {
      if (queued) return;
      this.mail.send(mail).catch((error: unknown) => {
        this.logger.error({ err: error, template: mail.template }, 'Email delivery failed');
      });
    });
  }
}
