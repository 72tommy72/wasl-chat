import { createHash, randomUUID } from 'node:crypto';

import { HttpStatus, Injectable, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  isTimeIdCursor,
  toPage,
  type Page,
} from '../common/pagination/cursor';
import type { EnvironmentVariables } from '../config/env.validation';
import type { Notification, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { RedisService } from '../infrastructure/redis/redis.service';
import { JobQueues } from '../jobs/job-queues.service';
import { JobHandlers } from '../jobs/job-workers.service';
import type { JobData, JobName } from '../jobs/jobs.types';
import { MailQueue } from '../mail/mail.queue';
import { mentionEmail } from '../mail/mail.templates';
import { PresenceService } from '../realtime/presence.service';
import { RealtimeEmitter } from '../realtime/realtime.emitter';
import { ServerEvent } from '../realtime/realtime.types';
import { BlocksService } from '../users/blocks.service';
import type { NotificationDto } from './dto/notification.dto';
import { PushNotifier } from '../push/push.notifier';

const MENTION_EMAIL_INTERVAL_SECONDS = 60 * 60;

/**
 * Notifications: what deserves a user's attention beyond the unread counters.
 *
 * | Trigger                 | In-app (row + realtime)  | Push (offline only)            | Email (offline only)       |
 * | ----------------------- | ------------------------ | ------------------------------ | -------------------------- |
 * | message                 | –  (unread counts cover it) | yes, unless the chat is muted | –                         |
 * | @mention                | MENTION                  | yes, even if muted             | ≤ 1 per chat per hour      |
 * | added to a group        | GROUP_INVITATION         | yes                            | –                          |
 * | reaction to my message  | MESSAGE_REACTION         | –                              | –                          |
 *
 * Built from committed domain events through the durable `notifications` queue. Rows are
 * idempotent by `dedupe_key`, so a retried job never notifies twice. Recipients with a block
 * relation to the actor, deactivated or suspended accounts, and the actor themself are skipped.
 * Notifications never contain message content: clients fetch it with their own permissions.
 */
@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly webAppUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: DomainEvents,
    private readonly queues: JobQueues,
    private readonly handlers: JobHandlers,
    private readonly presence: PresenceService,
    private readonly emitter: RealtimeEmitter,
    private readonly blocks: BlocksService,
    private readonly push: PushNotifier,
    private readonly mail: MailQueue,
    private readonly redis: RedisService,
    config: ConfigService<EnvironmentVariables, true>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(NotificationsService.name);
    this.webAppUrl = config.get('WEB_APP_URL', { infer: true });
  }

  onModuleInit(): void {
    this.handlers.register('notifications', 'message', (data) => this.onMessage(data));
    this.handlers.register('notifications', 'members-added', (data) => this.onMembersAdded(data));
    this.handlers.register('notifications', 'reaction', (data) => this.onReaction(data));

    this.events.on('message.created', ({ messageId, mentionedUserIds }) =>
      this.enqueue('message', { messageId, mentionedUserIds }, `message-${messageId}`),
    );
    // Mentions added by an edit notify too (dedupe keys keep earlier mentions from repeating).
    this.events.on('message.updated', async ({ messageId, mentionedUserIds }) => {
      if (mentionedUserIds.length > 0) {
        await this.enqueue('message', { messageId, mentionedUserIds });
      }
    });
    this.events.on('conversation.created', ({ conversationId, actorId, memberIds }) =>
      this.enqueue('members-added', {
        eventId: randomUUID(),
        conversationId,
        actorId,
        userIds: memberIds,
      }),
    );
    this.events.on('conversation.members-added', ({ conversationId, actorId, userIds }) =>
      this.enqueue('members-added', { eventId: randomUUID(), conversationId, actorId, userIds }),
    );
    this.events.on('reaction.added', ({ messageId, userId, emoji }) =>
      this.enqueue(
        'reaction',
        { messageId, userId, emoji },
        `reaction-${messageId}-${userId}-${createHash('sha256').update(emoji).digest('hex').slice(0, 16)}`,
      ),
    );
  }

  // ─── API ───────────────────────────────────────────────────────────────────────────────

  async list(
    userId: string,
    options: {
      cursor?: string | undefined;
      limit?: number | undefined;
      unread?: boolean | undefined;
    },
  ): Promise<Page<NotificationDto>> {
    const limit = options.limit ?? DEFAULT_PAGE_SIZE;
    const after =
      options.cursor === undefined ? undefined : decodeCursor(options.cursor, isTimeIdCursor);
    const rows = await this.prisma.notification.findMany({
      where: {
        userId,
        ...(options.unread === true ? { readAt: null } : {}),
        ...(after === undefined
          ? {}
          : {
              // `(created_at, id) < (t, i)` with a range bound the index can use.
              createdAt: { lte: new Date(after.t) },
              OR: [{ createdAt: { lt: new Date(after.t) } }, { id: { lt: after.i } }],
            }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    return toPage(rows, limit, toNotificationDto, (row) => ({
      t: row.createdAt.toISOString(),
      i: row.id,
    }));
  }

  async unreadCount(userId: string): Promise<number> {
    return this.prisma.notification.count({ where: { userId, readAt: null } });
  }

  async markRead(
    userId: string,
    notificationId: string,
    sessionId: string | null = null,
  ): Promise<void> {
    const updated = await this.prisma.notification.updateMany({
      where: { id: notificationId, userId, readAt: null },
      data: { readAt: new Date() },
    });
    if (updated.count > 0) {
      this.events.publish('notifications.read', {
        userId,
        notificationIds: [notificationId],
        sessionId,
      });
      return;
    }
    const exists = await this.prisma.notification.count({ where: { id: notificationId, userId } });
    if (exists === 0) {
      throw new AppException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOTIFICATION_NOT_FOUND,
        'Notification not found',
      );
    }
  }

  async markAllRead(userId: string, sessionId: string | null = null): Promise<number> {
    const updated = await this.prisma.notification.updateMany({
      where: { userId, readAt: null },
      data: { readAt: new Date() },
    });
    if (updated.count > 0) {
      this.events.publish('notifications.read', { userId, notificationIds: null, sessionId });
    }
    return updated.count;
  }

  // ─── Jobs ──────────────────────────────────────────────────────────────────────────────

  /**
   * Notifications for a new message: mention rows for mentioned members, pushes for members who
   * are offline (not muted, or mentioned), and a throttled email for offline mentions.
   *
   * Most members of a busy group are online and need nothing, so presence is checked first and
   * only the members who will be notified are looked at further (blocks, emails): for a
   * 200-member group the job no longer loads 200 users with their email addresses.
   */
  async onMessage({
    messageId,
    mentionedUserIds,
  }: JobData<'notifications', 'message'>): Promise<void> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        conversationId: true,
        senderId: true,
        type: true,
        deletedAt: true,
        conversation: { select: { type: true, title: true } },
      },
    });
    if (message === null) return;
    if (message.deletedAt !== null || message.type === 'SYSTEM') return;

    const members = await this.prisma.conversationMember.findMany({
      where: {
        conversationId: message.conversationId,
        userId: { not: message.senderId },
        user: { status: 'ACTIVE' },
      },
      select: { userId: true, mutedUntil: true },
    });
    const online = await this.presence.onlineAmong(members.map(({ userId }) => userId));
    const isOffline = (userId: string) => !(online?.has(userId) ?? false);
    const mentionedIds = new Set(mentionedUserIds);
    const candidates = members.filter(
      ({ userId }) => mentionedIds.has(userId) || isOffline(userId),
    );
    if (candidates.length === 0) return;

    const blocked = await this.blocks.relatedBlocks(
      message.senderId,
      candidates.map(({ userId }) => userId),
    );
    const recipients = candidates.filter(({ userId }) => !blocked.has(userId));
    const mentioned = new Set(
      recipients.filter(({ userId }) => mentionedIds.has(userId)).map(({ userId }) => userId),
    );

    const created = await this.createRows(
      [...mentioned].map((userId) => ({
        userId,
        type: 'MENTION',
        actorId: message.senderId,
        conversationId: message.conversationId,
        messageId,
        dedupeKey: `mention:${messageId}:${userId}`,
      })),
    );

    const now = Date.now();
    await this.push.send(
      recipients
        .filter(({ userId }) => isOffline(userId))
        .filter(
          ({ userId, mutedUntil }) =>
            mentioned.has(userId) || mutedUntil === null || mutedUntil.getTime() <= now,
        )
        .map(({ userId }) => ({
          userId,
          type: mentioned.has(userId) ? 'MENTION' : 'NEW_MESSAGE',
          conversationId: message.conversationId,
          messageId,
        })),
    );

    // Only for mentions this job just created: a retry does not send the email again.
    const emailIds = created.map(({ userId }) => userId).filter(isOffline);
    if (emailIds.length === 0) return;
    const people = await this.prisma.user.findMany({
      where: { id: { in: [...emailIds, message.senderId] } },
      select: { id: true, email: true, displayName: true },
    });
    const byId = new Map(people.map((person) => [person.id, person]));
    const conversationName =
      message.conversation.type === 'GROUP'
        ? (message.conversation.title ?? 'a group')
        : 'a direct message';
    for (const userId of emailIds) {
      const person = byId.get(userId);
      if (person === undefined) continue;
      if (!(await this.firstEmailInWindow(userId, message.conversationId))) continue;
      this.mail.enqueue(
        mentionEmail(
          person.email,
          person.displayName,
          byId.get(message.senderId)?.displayName ?? 'Someone',
          conversationName,
          `${this.webAppUrl}/conversations/${message.conversationId}`,
        ),
      );
    }
  }

  async onMembersAdded({
    eventId,
    conversationId,
    actorId,
    userIds,
  }: JobData<'notifications', 'members-added'>): Promise<void> {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { type: true, title: true },
    });
    if (conversation?.type !== 'GROUP') return;
    const members = await this.prisma.conversationMember.findMany({
      where: {
        conversationId,
        userId: { in: userIds.filter((id) => id !== actorId) },
        user: { status: 'ACTIVE' },
      },
      select: { userId: true },
    });
    const created = await this.createRows(
      members.map(({ userId }) => ({
        userId,
        type: 'GROUP_INVITATION',
        actorId,
        conversationId,
        data: { title: conversation.title },
        dedupeKey: `group-added:${eventId}:${userId}`,
      })),
    );
    const offline = await this.offline(created.map(({ userId }) => userId));
    await this.push.send(
      created
        .filter(({ userId }) => offline.has(userId))
        .map(({ userId }) => ({
          userId,
          type: 'GROUP_INVITATION',
          conversationId,
          messageId: null,
        })),
    );
  }

  async onReaction({
    messageId,
    userId,
    emoji,
  }: JobData<'notifications', 'reaction'>): Promise<void> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        senderId: true,
        conversationId: true,
        deletedAt: true,
        sender: { select: { status: true } },
      },
    });
    if (message === null) return;
    if (message.deletedAt !== null || message.senderId === userId) return;
    if (message.sender.status !== 'ACTIVE') return;
    if (await this.blocks.isBlockedBetween(userId, message.senderId)) return;
    await this.createRows([
      {
        userId: message.senderId,
        type: 'MESSAGE_REACTION',
        actorId: userId,
        conversationId: message.conversationId,
        messageId,
        data: { emoji },
        dedupeKey: `reaction:${messageId}:${userId}:${emoji}`,
      },
    ]);
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────────────────

  /** Inserts what is new (dedupe key), then tells each recipient's devices. */
  private async createRows(rows: Prisma.NotificationCreateManyInput[]): Promise<Notification[]> {
    if (rows.length === 0) return [];
    const created = await this.prisma.notification.createManyAndReturn({
      data: rows,
      skipDuplicates: true,
    });
    for (const notification of created) {
      this.emitter.toUsers([notification.userId], ServerEvent.NOTIFICATION_CREATED, {
        notification: toNotificationDto(notification),
      });
      this.events.publish('notification.created', {
        userId: notification.userId,
        notificationId: notification.id,
      });
    }
    return created;
  }

  /** Users without a live socket; everyone counts as offline when Redis is unavailable. */
  private async offline(userIds: string[]): Promise<Set<string>> {
    const online = await this.presence.onlineAmong(userIds);
    return new Set(userIds.filter((id) => !(online?.has(id) ?? false)));
  }

  /** Throttles mention emails: one per user and conversation per hour (Redis SET NX). */
  private async firstEmailInWindow(userId: string, conversationId: string): Promise<boolean> {
    if (!this.redis.isReady()) return false; // no throttle available: skip email, keep push
    try {
      const set = await this.redis.client.set(
        `notify:mention-email:${userId}:${conversationId}`,
        '1',
        'EX',
        MENTION_EMAIL_INTERVAL_SECONDS,
        'NX',
      );
      return set === 'OK';
    } catch {
      return false;
    }
  }

  private async enqueue<N extends JobName<'notifications'>>(
    name: N,
    data: JobData<'notifications', N>,
    jobId?: string,
  ): Promise<void> {
    const queued = await this.queues.add(
      'notifications',
      name,
      data,
      jobId === undefined ? {} : { jobId },
    );
    if (queued) return;
    const handler = this.handlers.get('notifications', name);
    try {
      await handler?.(data as never, undefined as never);
    } catch (error: unknown) {
      this.logger.warn({ err: error, job: name }, 'Notification processing failed');
    }
  }
}

function toNotificationDto(row: Notification): NotificationDto {
  return {
    id: row.id,
    type: row.type,
    actorId: row.actorId,
    conversationId: row.conversationId,
    messageId: row.messageId,
    data: (row.data ?? {}) as Record<string, unknown>,
    read: row.readAt !== null,
    createdAt: row.createdAt,
  };
}
