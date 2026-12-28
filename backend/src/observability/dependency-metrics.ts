import { Injectable, type OnModuleInit } from '@nestjs/common';

import { withTimeout } from '../common/utils/with-timeout';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { RedisService } from '../infrastructure/redis/redis.service';
import { JobQueues } from '../jobs/job-queues.service';
import { DEAD_LETTER_QUEUE, QUEUE_NAMES } from '../jobs/jobs.types';
import { DomainEvents } from '../common/events/domain-events';
import { MetricsService } from './metrics.service';

const QUEUE_STATES = ['waiting', 'active', 'delayed', 'failed'] as const;

/**
 * Metrics about the dependencies and the domain, read from their owners: the database pool and
 * Redis state at scrape time, queue depths from Redis (bounded by a timeout, so a scrape never
 * hangs on an outage), and domain counters from the event bus.
 */
@Injectable()
export class DependencyMetrics implements OnModuleInit {
  constructor(
    private readonly metrics: MetricsService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly queues: JobQueues,
    private readonly events: DomainEvents,
  ) {}

  onModuleInit(): void {
    const prisma = this.prisma;
    const redis = this.redis;
    const queues = this.queues;

    this.metrics.gauge(
      'chat_db_pool_connections',
      'PostgreSQL pool of this process: open (total), idle, and queries waiting for a connection',
      ['state'],
      function collect() {
        const stats = prisma.poolStats();
        this.set({ state: 'total' }, stats.total);
        this.set({ state: 'idle' }, stats.idle);
        this.set({ state: 'waiting' }, stats.waiting);
        this.set({ state: 'max' }, stats.max);
      },
    );
    this.metrics.gauge(
      'chat_redis_up',
      '1 when the main Redis connection is ready',
      [],
      function collect() {
        this.set(redis.isReady() ? 1 : 0);
      },
    );
    this.metrics.gauge(
      'chat_queue_jobs',
      'Jobs per queue and state, read from Redis at scrape time (absent while Redis is down)',
      ['queue', 'state'],
      async function collect() {
        if (queues.connection.status !== 'ready') return;
        // Dead letters are never consumed: their `waiting` count is the number to look at.
        await Promise.all(
          [...QUEUE_NAMES, DEAD_LETTER_QUEUE].map(async (name) => {
            const counts = await withTimeout(
              queues.queue(name).getJobCounts(...QUEUE_STATES),
              1_000,
            ).catch(() => undefined);
            if (counts === undefined) return;
            for (const state of QUEUE_STATES) this.set({ queue: name, state }, counts[state] ?? 0);
          }),
        );
      },
    );

    this.events.on('message.created', () => {
      this.metrics.messagesCreated.inc();
    });
  }
}
