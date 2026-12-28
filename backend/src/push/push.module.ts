import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';

import type { EnvironmentVariables } from '../config/env.validation';
import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { PushDevicesController } from './push-devices.controller';
import { PushNotifier } from './push.notifier';
import { PushService } from './push.service';
import { PushTransport } from './push.types';
import { FcmPushTransport } from './transports/fcm-push.transport';
import { parseServiceAccount } from './transports/google-service-account';
import { LogPushTransport } from './transports/log-push.transport';
import { MemoryPushTransport } from './transports/memory-push.transport';

/** Device push tokens and push delivery (docs/notifications.md). */
@Module({
  imports: [PrismaModule],
  controllers: [PushDevicesController],
  providers: [
    {
      provide: PushTransport,
      inject: [ConfigService, PinoLogger],
      useFactory: (
        config: ConfigService<EnvironmentVariables, true>,
        logger: PinoLogger,
      ): PushTransport => {
        logger.setContext('PushTransport');
        switch (config.get('PUSH_TRANSPORT', { infer: true })) {
          case 'fcm': {
            // Presence and shape are guaranteed by env validation when PUSH_TRANSPORT=fcm.
            const account = parseServiceAccount(config.get('FCM_SERVICE_ACCOUNT', { infer: true }));
            if (account === undefined) throw new Error('FCM_SERVICE_ACCOUNT is not usable');
            return new FcmPushTransport(account, logger);
          }
          case 'memory':
            return new MemoryPushTransport();
          case 'log':
            return new LogPushTransport(logger);
        }
      },
    },
    PushService,
    { provide: PushNotifier, useExisting: PushService },
  ],
  exports: [PushNotifier, PushService, PushTransport],
})
export class PushModule {}
