import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../config/env.validation';
import { JobQueues } from './job-queues.service';
import { JobHandlers, JobWorkers, WORKERS_ENABLED } from './job-workers.service';

/** Background jobs infrastructure; global so any feature module can enqueue or register handlers. */
@Global()
@Module({
  providers: [
    JobQueues,
    JobHandlers,
    JobWorkers,
    {
      provide: WORKERS_ENABLED,
      inject: [ConfigService],
      useFactory: (config: ConfigService<EnvironmentVariables, true>): boolean =>
        config.get('QUEUE_WORKERS_ENABLED', { infer: true }),
    },
  ],
  exports: [JobQueues, JobHandlers],
})
export class JobsModule {}
