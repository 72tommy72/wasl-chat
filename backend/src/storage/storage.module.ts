import { Injectable, Module, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';

import { DomainEvents } from '../common/events/domain-events';
import type { EnvironmentVariables } from '../config/env.validation';
import { JobQueues } from '../jobs/job-queues.service';
import { JobHandlers } from '../jobs/job-workers.service';
import { LocalStorageService } from './local-storage.service';
import { S3StorageService } from './s3-storage.service';
import { StorageService } from './storage.service';

/** Deletes files that no database row references any more (published after commit). */
@Injectable()
class OrphanedFilesSubscriber implements OnModuleInit {
  constructor(
    private readonly events: DomainEvents,
    private readonly storage: StorageService,
    private readonly queues: JobQueues,
    private readonly handlers: JobHandlers,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext('StorageCleanup');
  }

  onModuleInit(): void {
    this.handlers.register('maintenance', 'delete-files', ({ keys }) => this.storage.delete(keys));
    // A durable job, so a storage hiccup is retried; in-process when Redis is unreachable.
    this.events.on('storage.orphaned', async ({ keys }) => {
      if (await this.queues.add('maintenance', 'delete-files', { keys })) return;
      try {
        await this.storage.delete(keys);
      } catch (error: unknown) {
        this.logger.warn({ err: error, count: keys.length }, 'Failed to delete orphaned files');
      }
    });
  }
}

export function createStorage(config: ConfigService<EnvironmentVariables, true>): StorageService {
  switch (config.get('STORAGE_DRIVER', { infer: true })) {
    case 's3': {
      const accessKeyId = config.get('S3_ACCESS_KEY_ID', { infer: true });
      const secretAccessKey = config.get('S3_SECRET_ACCESS_KEY', { infer: true });
      return new S3StorageService({
        // Presence is guaranteed by env validation when STORAGE_DRIVER=s3.
        bucket: config.get('S3_BUCKET', { infer: true }),
        region: config.get('S3_REGION', { infer: true }),
        endpoint: config.get('S3_ENDPOINT', { infer: true }),
        forcePathStyle: config.get('S3_FORCE_PATH_STYLE', { infer: true }),
        credentials:
          accessKeyId === undefined || secretAccessKey === undefined
            ? undefined
            : { accessKeyId, secretAccessKey },
      });
    }
    case 'local':
      return new LocalStorageService(config.get('STORAGE_LOCAL_DIR', { infer: true }));
  }
}

@Module({
  providers: [
    { provide: StorageService, inject: [ConfigService], useFactory: createStorage },
    OrphanedFilesSubscriber,
  ],
  exports: [StorageService],
})
export class StorageModule implements OnApplicationShutdown {
  constructor(private readonly storage: StorageService) {}

  onApplicationShutdown(): void {
    // Closes the HTTP keep-alive sockets of the S3 client.
    if (this.storage instanceof S3StorageService) this.storage.client.destroy();
  }
}
