import { HttpException, HttpStatus, Injectable, type OnModuleInit } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import { PostingPolicy } from '../conversations/posting-policy.service';
import type { ScheduledMessage } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { JobQueues } from '../jobs/job-queues.service';
import { JobHandlers } from '../jobs/job-workers.service';
import type { ScheduledMessageDto } from './dto/scheduled-message.dto';
import { MessagesService } from './messages.service';

const MIN_LEAD_MS = 10_000;
const MAX_LEAD_MS = 365 * 24 * 60 * 60 * 1000;
/** A due message whose job did not run within this long is dispatched by the sweep. */
const SWEEP_GRACE_MS = 30_000;
/** A claim older than this belongs to a dispatcher that died; it can be taken over. */
const CLAIM_LEASE_MS = 2 * 60_000;
export const MAX_PENDING_PER_USER = 100;
/** `failure_reason` of a scheduled message whose sender was suspended or deactivated. */
export const SENDER_INACTIVE = 'SENDER_INACTIVE';

/**
 * Messages that send themselves later.
 *
 * - A delayed `scheduled` job fires at `scheduled_for`. A minute-by-minute sweep catches any
 *   job lost with Redis, so the database row is the source of truth.
 * - Dispatch first *claims* the row (PENDING → SENDING, conditional), so a cancel and a dispatch
 *   cannot both win. A claim left by a crashed dispatcher expires after two minutes and the sweep
 *   takes it over.
 * - The send goes through the normal pipeline with the row's id as `clientMessageId`: a retry
 *   after a crash returns the same message instead of sending twice.
 * - Permission is checked again at send time (account still active, still a member, no block).
 *   A permanent refusal marks the row FAILED with the error code; transient errors are retried.
 * - Deactivation deletes the account's unsent scheduled messages (they are personal data).
 *   Suspension does not: if the account is reactivated before they are due, they still send.
 */
@Injectable()
export class ScheduledMessagesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly posting: PostingPolicy,
    private readonly messages: MessagesService,
    private readonly queues: JobQueues,
    private readonly handlers: JobHandlers,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(ScheduledMessagesService.name);
  }

  onModuleInit(): void {
    this.handlers.register('scheduled', 'send', ({ scheduledMessageId }) =>
      this.dispatch(scheduledMessageId),
    );
    this.handlers.register('maintenance', 'dispatch-due-scheduled', async () => {
      await this.dispatchDue();
    });
  }

  async create(
    userId: string,
    conversationId: string,
    input: { content: string; scheduledFor: Date; replyToId?: string | undefined },
  ): Promise<ScheduledMessageDto> {
    assertWindow(input.scheduledFor);
    const membership = await this.access.requireMember(conversationId, userId);
    await this.posting.assertCanPost(userId, membership);
    const pending = await this.prisma.scheduledMessage.count({
      where: { senderId: userId, status: 'PENDING' },
    });
    if (pending >= MAX_PENDING_PER_USER) {
      throw new AppException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `At most ${String(MAX_PENDING_PER_USER)} scheduled messages can be pending`,
      );
    }
    const row = await this.prisma.scheduledMessage.create({
      data: {
        conversationId,
        senderId: userId,
        content: input.content,
        replyToId: input.replyToId ?? null,
        scheduledFor: input.scheduledFor,
      },
    });
    await this.schedule(row);
    return toDto(row);
  }

  async list(userId: string, conversationId?: string): Promise<ScheduledMessageDto[]> {
    const rows = await this.prisma.scheduledMessage.findMany({
      where: {
        senderId: userId,
        status: 'PENDING',
        ...(conversationId === undefined ? {} : { conversationId }),
      },
      orderBy: [{ scheduledFor: 'asc' }, { id: 'asc' }],
      take: MAX_PENDING_PER_USER,
    });
    return rows.map(toDto);
  }

  async update(
    userId: string,
    id: string,
    input: { content?: string | undefined; scheduledFor?: Date | undefined },
  ): Promise<ScheduledMessageDto> {
    if (input.scheduledFor !== undefined) assertWindow(input.scheduledFor);
    const updated = await this.prisma.scheduledMessage.updateManyAndReturn({
      where: { id, senderId: userId, status: 'PENDING' },
      data: {
        ...(input.content === undefined ? {} : { content: input.content }),
        ...(input.scheduledFor === undefined ? {} : { scheduledFor: input.scheduledFor }),
      },
    });
    const row = updated[0];
    if (row === undefined) throw await this.notPending(userId, id);
    // The previous job finds the row rescheduled and does nothing; this one fires on time.
    if (input.scheduledFor !== undefined) await this.schedule(row);
    return toDto(row);
  }

  async cancel(userId: string, id: string): Promise<void> {
    const cancelled = await this.prisma.scheduledMessage.updateMany({
      where: { id, senderId: userId, status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
    if (cancelled.count === 0) throw await this.notPending(userId, id);
  }

  /** Sends one scheduled message if it is still pending and due. Idempotent. */
  async dispatch(id: string): Promise<void> {
    const now = Date.now();
    const claimed = await this.prisma.scheduledMessage.updateManyAndReturn({
      where: {
        id,
        OR: [
          { status: 'PENDING', scheduledFor: { lte: new Date(now + 1_000) } },
          { status: 'SENDING', updatedAt: { lt: new Date(now - CLAIM_LEASE_MS) } },
        ],
      },
      data: { status: 'SENDING' },
    });
    const row = claimed[0];
    if (row === undefined) return; // cancelled, rescheduled later, being sent, or sent

    // There is no request (and no session check) behind a scheduled send, so the account
    // status is checked here: a suspended or deactivated sender sends nothing.
    const sender = await this.prisma.user.findUnique({
      where: { id: row.senderId },
      select: { status: true },
    });
    if (sender?.status !== 'ACTIVE') {
      await this.prisma.scheduledMessage.update({
        where: { id },
        data: { status: 'FAILED', failureReason: SENDER_INACTIVE },
      });
      this.logger.info(
        { event: 'scheduled_message_failed', id, reason: SENDER_INACTIVE },
        'Scheduled message not sent',
      );
      return;
    }

    try {
      const { message } = await this.messages.send(row.senderId, row.conversationId, {
        clientMessageId: row.id,
        content: row.content,
        replyToId: row.replyToId,
      });
      await this.prisma.scheduledMessage.update({
        where: { id },
        data: { status: 'SENT', sentMessageId: message.id },
      });
    } catch (error: unknown) {
      if (error instanceof HttpException && error.getStatus() < 500) {
        // Not allowed any more (left the group, blocked, deleted reply target): final.
        const reason = error instanceof AppException ? error.code : 'REJECTED';
        await this.prisma.scheduledMessage.update({
          where: { id },
          data: { status: 'FAILED', failureReason: reason },
        });
        this.logger.info(
          { event: 'scheduled_message_failed', id, reason },
          'Scheduled message not sent',
        );
        return;
      }
      // Transient: release the claim and let the job retry.
      await this.prisma.scheduledMessage.update({ where: { id }, data: { status: 'PENDING' } });
      throw error;
    }
  }

  async dispatchDue(now = new Date()): Promise<number> {
    const due = await this.prisma.scheduledMessage.findMany({
      where: {
        OR: [
          { status: 'PENDING', scheduledFor: { lte: new Date(now.getTime() - SWEEP_GRACE_MS) } },
          { status: 'SENDING', updatedAt: { lt: new Date(now.getTime() - CLAIM_LEASE_MS) } },
        ],
      },
      orderBy: { scheduledFor: 'asc' },
      take: 100,
      select: { id: true },
    });
    for (const { id } of due) {
      try {
        await this.dispatch(id);
      } catch (error: unknown) {
        this.logger.warn({ err: error, id }, 'Scheduled message dispatch failed; retried later');
      }
    }
    return due.length;
  }

  private async schedule(row: ScheduledMessage): Promise<void> {
    const delay = Math.max(0, row.scheduledFor.getTime() - Date.now());
    // One job per (row, time): rescheduling adds a new job instead of mutating the old one.
    await this.queues.add(
      'scheduled',
      'send',
      { scheduledMessageId: row.id },
      { delay, jobId: `scheduled-${row.id}-${String(row.scheduledFor.getTime())}` },
    );
    // If Redis is down the job is not created; the sweep sends the message when it is due.
  }

  private async notPending(userId: string, id: string): Promise<AppException> {
    const row = await this.prisma.scheduledMessage.findFirst({
      where: { id, senderId: userId },
      select: { status: true },
    });
    return row === null
      ? new AppException(
          HttpStatus.NOT_FOUND,
          ErrorCode.SCHEDULED_MESSAGE_NOT_FOUND,
          'Scheduled message not found',
        )
      : new AppException(
          HttpStatus.CONFLICT,
          ErrorCode.SCHEDULED_MESSAGE_NOT_EDITABLE,
          `This scheduled message is ${row.status.toLowerCase()} and can no longer be changed`,
        );
  }
}

function assertWindow(when: Date): void {
  const lead = when.getTime() - Date.now();
  if (Number.isNaN(lead) || lead < MIN_LEAD_MS || lead > MAX_LEAD_MS) {
    throw new AppException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.SCHEDULE_IN_PAST,
      'Schedule between 10 seconds and 365 days from now',
    );
  }
}

function toDto(row: ScheduledMessage): ScheduledMessageDto {
  return {
    id: row.id,
    conversationId: row.conversationId,
    content: row.content,
    replyToId: row.replyToId,
    scheduledFor: row.scheduledFor,
    status: row.status,
    sentMessageId: row.sentMessageId,
    failureReason: row.failureReason,
    createdAt: row.createdAt,
  };
}
