import {
  Inject,
  Injectable,
  Optional,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { PinoLogger } from 'nestjs-pino';

import { withTimeout } from '../common/utils/with-timeout';
import { ErrorReporter } from '../observability/error-reporter';
import { MetricsService } from '../observability/metrics.service';
import type { EnvironmentVariables } from '../config/env.validation';
import { JobQueues, queuePrefix } from './job-queues.service';
import {
  QUEUE_NAMES,
  QUEUE_POLICIES,
  SCHEDULES,
  type JobData,
  type JobName,
  type QueueName,
} from './jobs.types';

type Handler = (data: never, job: Job) => Promise<void>;

/**
 * Where feature modules register what each job does (in `onModuleInit`). Kept apart from the
 * workers so that producers and handlers can live in any module without import cycles.
 */
@Injectable()
export class JobHandlers {
  private readonly handlers = new Map<string, Handler>();

  register<Q extends QueueName, N extends JobName<Q>>(
    queue: Q,
    name: N,
    handler: (data: JobData<Q, N>, job: Job) => Promise<void>,
  ): void {
    this.handlers.set(`${queue}/${name}`, handler as Handler);
  }

  get(queue: string, name: string): Handler | undefined {
    return this.handlers.get(`${queue}/${name}`);
  }
}

export const WORKERS_ENABLED = Symbol('WORKERS_ENABLED');

/**
 * Consumers. One BullMQ worker per queue in processes with QUEUE_WORKERS_ENABLED=true: the API
 * itself in small deployments, or a dedicated `dist/worker.js` process that scales separately.
 *
 * - Retries: per-queue attempts with exponential backoff (jobs.types.ts).
 * - Dead letters: a job that fails its last attempt is copied to the `dead-letter` queue with
 *   its error, for inspection and manual replay (payloads of sensitive queues are omitted).
 * - Shutdown: `close()` waits for running jobs to finish; unfinished ones are retried later.
 */
const SCHEDULE_TIMEOUT_MS = 5_000;

@Injectable()
export class JobWorkers implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly workers: Worker[] = [];
  /** BullMQ does not close connections it was given; they are closed after the workers. */
  private readonly connections: Redis[] = [];

  constructor(
    private readonly queues: JobQueues,
    private readonly handlers: JobHandlers,
    private readonly config: ConfigService<EnvironmentVariables, true>,
    @Inject(WORKERS_ENABLED) private readonly enabled: boolean,
    private readonly logger: PinoLogger,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly reporter?: ErrorReporter,
  ) {
    this.logger.setContext(JobWorkers.name);
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    const prefix = queuePrefix(this.config);
    for (const name of QUEUE_NAMES) {
      // A duplicate of the producer connection, with the settings blocking commands require.
      const connection = this.queues.connection.duplicate({
        connectionName: `chat-backend:worker:${name}`,
        enableOfflineQueue: true,
        maxRetriesPerRequest: null,
      });
      connection.on('error', () => undefined);
      this.connections.push(connection);
      const worker = new Worker(name, (job) => this.process(name, job), {
        connection,
        prefix,
        concurrency: QUEUE_POLICIES[name].concurrency,
        autorun: true,
        // After an outage, resume within 2 s instead of BullMQ's default 15 s (its retry timer
        // also holds the process open that long after a shutdown during an outage).
        runRetryDelay: 2_000,
      });
      worker.on('failed', (job, error) => {
        void this.onFailed(name, job, error);
      });
      // Reconnect attempts fail every few hundred milliseconds during an outage: one warning
      // per outage and queue, and one line when it is over.
      let down = false;
      worker.on('error', (error) => {
        if (down) return;
        down = true;
        this.logger.warn({ err: error, queue: name }, 'Worker connection lost; retrying');
      });
      connection.on('ready', () => {
        if (!down) return;
        down = false;
        this.logger.info({ queue: name }, 'Worker connection restored');
      });
      this.workers.push(worker);
    }
    // Never awaited: BullMQ waits for a connection before it sends a command, so with Redis down
    // at boot an awaited registration would keep the API from ever listening. Registration is
    // idempotent and is repeated whenever the connection is (re)established.
    void this.registerSchedules();
    this.queues.connection.on('ready', () => void this.registerSchedules());
    this.logger.info({ queues: QUEUE_NAMES }, 'Job workers started');
  }

  /** Registers the recurring maintenance jobs (idempotent). Resolves even if Redis is down. */
  async registerSchedules(): Promise<void> {
    if (this.queues.connection.status !== 'ready') return; // done on the next 'ready'
    for (const schedule of SCHEDULES) {
      await withTimeout(
        this.queues
          .queue('maintenance')
          .upsertJobScheduler(
            schedule.name,
            { every: schedule.everyMs },
            { name: schedule.name, data: {} },
          ),
        SCHEDULE_TIMEOUT_MS,
      ).catch((error: unknown) => {
        this.logger.warn({ err: error, schedule: schedule.name }, 'Could not register schedule');
      });
    }
  }

  async onApplicationShutdown(): Promise<void> {
    // Waits for running jobs (bounded); unfinished ones are picked up again after their lock
    // expires. Without a connection nothing can finish cleanly, and a graceful close would wait
    // for the connection: force-close at once, so a shutdown during an outage stays fast.
    await Promise.all(
      this.workers.map((worker, index) => {
        const connected = this.connections[index]?.status === 'ready';
        return withTimeout(worker.close(!connected), connected ? 10_000 : 1_000).catch(
          () => undefined,
        );
      }),
    );
    for (const connection of this.connections) connection.disconnect();
  }

  private async process(queue: QueueName, job: Job): Promise<void> {
    const handler = this.handlers.get(queue, job.name);
    if (handler === undefined) throw new Error(`No handler for ${queue}/${job.name}`);
    const stop = this.metrics?.jobDuration.startTimer({ queue });
    try {
      await handler(job.data as never, job);
      this.metrics?.jobs.inc({ queue, outcome: 'completed' });
    } catch (error: unknown) {
      this.metrics?.jobs.inc({ queue, outcome: 'failed' });
      throw error;
    } finally {
      stop?.();
    }
  }

  private async onFailed(queue: QueueName, job: Job | undefined, error: Error): Promise<void> {
    if (job === undefined) return;
    const attempts = job.opts.attempts ?? 1;
    const final = job.attemptsMade >= attempts;
    this.logger.warn(
      { err: error, queue, job: job.name, jobId: job.id, attempt: job.attemptsMade, final },
      final ? 'Job failed permanently' : 'Job failed; will retry',
    );
    if (!final) return;
    this.reporter?.report(error, { source: 'job', queue, job: job.name });
    await this.queues
      .queue('dead-letter')
      .add(`${queue}/${job.name}`, {
        queue,
        name: job.name,
        jobId: job.id ?? null,
        data: QUEUE_POLICIES[queue].sensitive ? null : (job.data as unknown),
        failedReason: error.message,
        attempts: job.attemptsMade,
        failedAt: new Date().toISOString(),
      })
      .catch(() => undefined);
  }
}
