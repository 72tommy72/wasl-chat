import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import { PostingPolicy } from '../conversations/posting-policy.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MAX_REACTIONS_PER_USER } from './dto/message.dto';
import { notExpired } from './message.mapper';

/**
 * Emoji reactions: a set per (message, user). Adding twice or removing a missing reaction is a
 * no-op (idempotent), and only real changes publish events.
 */
@Injectable()
export class ReactionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly posting: PostingPolicy,
    private readonly events: DomainEvents,
  ) {}

  async add(
    userId: string,
    conversationId: string,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    const membership = await this.access.requireMember(conversationId, userId);
    await this.findReactable(conversationId, messageId);
    await this.posting.assertCanPost(userId, membership);

    const mine = await this.prisma.messageReaction.findMany({
      where: { messageId, userId },
      select: { emoji: true },
    });
    if (mine.some((reaction) => reaction.emoji === emoji)) return;
    // Soft limit: two concurrent adds can exceed it by one, which is harmless.
    if (mine.length >= MAX_REACTIONS_PER_USER) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.REACTION_LIMIT_REACHED,
        `At most ${String(MAX_REACTIONS_PER_USER)} different reactions per message`,
      );
    }
    const created = await this.prisma.messageReaction.createMany({
      data: [{ messageId, userId, emoji }],
      skipDuplicates: true,
    });
    if (created.count > 0) {
      await this.touch(messageId);
      this.events.publish('reaction.added', { conversationId, messageId, userId, emoji });
    }
  }

  async remove(
    userId: string,
    conversationId: string,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    await this.access.requireMember(conversationId, userId);
    await this.findReactable(conversationId, messageId);
    const removed = await this.prisma.messageReaction.deleteMany({
      where: { messageId, userId, emoji },
    });
    if (removed.count > 0) {
      await this.touch(messageId);
      this.events.publish('reaction.removed', { conversationId, messageId, userId, emoji });
    }
  }

  /** Offline sync finds changed messages by `updated_at`; reactions are part of a message. */
  private async touch(messageId: string): Promise<void> {
    await this.prisma.message.update({ where: { id: messageId }, data: { updatedAt: new Date() } });
  }

  private async findReactable(conversationId: string, messageId: string): Promise<void> {
    const message = await this.prisma.message.findFirst({
      where: {
        id: messageId,
        conversationId,
        deletedAt: null,
        type: { not: 'SYSTEM' },
        ...notExpired(new Date()),
      },
      select: { id: true },
    });
    if (message === null) {
      throw new AppException(
        HttpStatus.NOT_FOUND,
        ErrorCode.MESSAGE_NOT_FOUND,
        'Message not found',
      );
    }
  }
}
