import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, type DefaultJobOptions, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { PinoLogger } from 'nestjs-pino';

import { withTimeout } from '../common/utils/with-timeout';
import type { EnvironmentVariables } from '../config/env.validation';
import {
  DEAD_LETTER_QUEUE,
  QUEUE_NAMES,
  QUEUE_POLICIES,
  type JobData,
  type JobName,
  type QueueName,
} from './jobs.types';

const ENQUEUE_TIMEOUT_MS = 2_000;

export function queuePrefix(config: ConfigService<EnvironmentVariables, true>): string {
  return `chat:${config.get('NODE_ENV', { infer: true })}:bull`;
}

/**
 * Producer side of the background jobs (BullMQ on Redis). Available in every process; workers
 * run where QUEUE_WORKERS_ENABLED=true (see JobWorkers).
 *
 * Enqueuing never throws: it returns false when Redis is unreachable (the producer connection
 * fails fast instead of buffering), and callers decide on a fallback — usually doing the work
 * in-process, which is what the system did before queues existed.
 */
@Injectable()
export class JobQueues implements OnApplicationShutdown {
  readonly connection: Redis;
  private readonly queues = new Map<string, Queue>();

  constructor(
    config: ConfigService<EnvironmentVariables, true>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(JobQueues.name);
    this.connection = new Redis(config.get('REDIS_URL', { infer: true }), {
      connectionName: 'chat-backend:jobs',
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      disconnectTimeout: 500,
      retryStrategy: (attempt: number) => Math.min(attempt * 200, 5_000),
    });
    this.connection.on('error', () => {
      // Reported once per outage by RedisService on the main connection.
    });
    const prefix = queuePrefix(config);
    const queues: [string, DefaultJobOptions][] = [
      ...QUEUE_NAMES.map((name): [string, DefaultJobOptions] => [
        name,
        QUEUE_POLICIES[name].defaults,
      ]),
      // Dead letters are kept for a month for inspection and manual replay.
      [DEAD_LETTER_QUEUE, { removeOnComplete: true, removeOnFail: { age: 30 * 86_400 } }],
    ];
    for (const [name, defaultJobOptions] of queues) {
      const queue = new Queue(name, { connection: this.connection, prefix, defaultJobOptions });
      queue.on('error', () => undefined);
      this.queues.set(name, queue);
    }
  }

  async add<Q extends QueueName, N extends JobName<Q>>(
    queue: Q,
    name: N,
    data: JobData<Q, N>,
    options: JobsOptions = {},
  ): Promise<boolean> {
    // BullMQ waits for a connection instead of failing; do not let a request wait on an outage.
    if (this.connection.status !== 'ready') {
      this.logger.warn({ queue, job: name }, 'Could not enqueue job: Redis is not connected');
      return false;
    }
    try {
      await withTimeout(this.queue(queue).add(name, data, options), ENQUEUE_TIMEOUT_MS);
      return true;
    } catch (error: unknown) {
      this.logger.warn({ err: error, queue, job: name }, 'Could not enqueue job');
      return false;
    }
  }

  queue(name: string): Queue {
    const queue = this.queues.get(name);
    if (queue === undefined) throw new Error(`Unknown queue ${name}`);
    return queue;
  }

  async onApplicationShutdown(): Promise<void> {
    // Queue.close() waits for the connection; during an outage it would never return.
    if (this.connection.status === 'ready') {
      await Promise.all(
        [...this.queues.values()].map((queue) =>
          withTimeout(queue.close(), 2_000).catch(() => undefined),
        ),
      );
      await this.connection.quit().catch(() => undefined);
    } else {
      this.connection.disconnect();
    }
  }
}
