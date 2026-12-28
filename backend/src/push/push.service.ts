import { Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import type { Job } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';

import { DomainEvents } from '../common/events/domain-events';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { uniqueViolation } from '../infrastructure/prisma/prisma-errors';
import { JobQueues } from '../jobs/job-queues.service';
import { JobHandlers } from '../jobs/job-workers.service';
import type { JobData } from '../jobs/jobs.types';
import { MetricsService } from '../observability/metrics.service';
import type { PushPlatform } from '../generated/prisma/client';
import { PushNotifier, type PushNotification } from './push.notifier';
import { PushTransport, type PushOutcome } from './push.types';

/**
 * Push delivery to the signed-in devices of a user (docs/notifications.md).
 *
 * - Devices register an FCM token for their session; signing out or revoking the session
 *   removes it, so a device that is no longer signed in never receives pushes.
 * - Every push is a durable `push/deliver` job (5 attempts, exponential backoff). A retry only
 *   goes to the devices whose last attempt was temporary, so the others never get a duplicate.
 * - Tokens the provider reports as dead are deleted; permanent rejections are logged.
 * - With Redis down, pushes are delivered in-process at once (no retry).
 */
@Injectable()
export class PushService extends PushNotifier implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: JobQueues,
    private readonly handlers: JobHandlers,
    private readonly events: DomainEvents,
    private readonly transport: PushTransport,
    private readonly logger: PinoLogger,
    @Optional() private readonly metrics?: MetricsService,
  ) {
    super();
    this.logger.setContext(PushService.name);
  }

  onModuleInit(): void {
    this.handlers.register('push', 'deliver', (data, job) => this.deliver(data, job));
    this.events.on('session.revoked', async ({ sessionIds }) => {
      await this.prisma.pushDevice.deleteMany({ where: { sessionId: { in: sessionIds } } });
    });
  }

  // ─── Devices ───────────────────────────────────────────────────────────────────────────

  /**
   * Registers (or replaces) the push token of a session. A token already registered by another
   * session moves to this one: the device changed hands or accounts, and the previous account
   * must not keep receiving pushes on it.
   */
  async register(
    userId: string,
    sessionId: string,
    token: string,
    platform: PushPlatform,
  ): Promise<void> {
    const write = () =>
      this.prisma.$transaction([
        this.prisma.pushDevice.deleteMany({ where: { token, sessionId: { not: sessionId } } }),
        this.prisma.pushDevice.upsert({
          where: { sessionId },
          create: { userId, sessionId, token, platform },
          update: { token, platform },
        }),
      ]);
    try {
      await write();
    } catch (error: unknown) {
      // Two sessions registering the same token at the same moment: the loser retries once,
      // and its delete then sees the winner's row.
      if (uniqueViolation(error) === undefined) throw error;
      await write();
    }
  }

  async unregister(sessionId: string): Promise<void> {
    await this.prisma.pushDevice.deleteMany({ where: { sessionId } });
  }

  // ─── Delivery ──────────────────────────────────────────────────────────────────────────

  async send(pushes: PushNotification[]): Promise<void> {
    await Promise.all(
      pushes.map(async (push) => {
        const data: JobData<'push', 'deliver'> = { ...push };
        // A retried notifications job decides the same pushes again: one job per message and
        // user keeps them from being delivered twice.
        const jobId =
          push.messageId === null
            ? undefined
            : `push-${push.type}-${push.messageId}-${push.userId}`;
        const queued = await this.queues.add('push', 'deliver', data, jobId ? { jobId } : {});
        if (!queued) await this.deliver(data);
      }),
    );
  }

  async deliver(data: JobData<'push', 'deliver'>, job?: Job): Promise<void> {
    const devices = await this.prisma.pushDevice.findMany({
      where: {
        userId: data.userId,
        ...(data.deviceIds === undefined ? {} : { id: { in: data.deviceIds } }),
        session: { revokedAt: null, expiresAt: { gt: new Date() } },
      },
      select: { id: true, token: true, platform: true },
    });
    if (devices.length === 0) return;

    const message = {
      type: data.type,
      conversationId: data.conversationId,
      messageId: data.messageId,
    };
    const results = await Promise.all(
      devices.map(async (device) => ({ device, outcome: await this.sendOne(device, message) })),
    );
    for (const { outcome } of results) this.metrics?.pushDeliveries.inc({ outcome });

    const dead = results.filter(({ outcome }) => outcome === 'invalid-token');
    if (dead.length > 0) {
      // By id and token: a device that re-registered meanwhile keeps its new token.
      await this.prisma.pushDevice.deleteMany({
        where: { OR: dead.map(({ device }) => ({ id: device.id, token: device.token })) },
      });
    }

    const retry = results
      .filter(({ outcome }) => outcome === 'retry')
      .map(({ device }) => device.id);
    if (retry.length === 0) return;
    if (job === undefined) {
      this.logger.warn({ userId: data.userId, devices: retry.length }, 'Pushes not retried');
      return;
    }
    await job.updateData({ ...data, deviceIds: retry });
    throw new Error(`${String(retry.length)} push deliveries will be retried`);
  }

  private async sendOne(
    device: { token: string; platform: PushPlatform },
    message: {
      type: PushNotification['type'];
      conversationId: string | null;
      messageId: string | null;
    },
  ): Promise<PushOutcome> {
    try {
      return await this.transport.send(device, message);
    } catch (error: unknown) {
      // Transports map problems to outcomes; an exception is unexpected but still temporary.
      this.logger.warn({ err: error, platform: device.platform }, 'Push transport failed');
      return 'retry';
    }
  }
}
