import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import {
  ConversationAccessService,
  hasRole,
  insufficientRole,
} from '../conversations/conversation-access.service';
import { PostingPolicy } from '../conversations/posting-policy.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MediaUrlSigner } from '../media/media-url.signer';
import type { MessageDto } from './dto/message.dto';
import { MESSAGE_SELECT, notExpired, shownTo, toMessageDto } from './message.mapper';

export const MAX_PINS_PER_CONVERSATION = 50;

/**
 * Pinned messages. In groups, admins and the owner pin; in direct conversations, either person.
 * Pins take the conversation lock, so the per-conversation limit holds under concurrency.
 */
@Injectable()
export class PinsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly posting: PostingPolicy,
    private readonly events: DomainEvents,
    private readonly signer: MediaUrlSigner,
  ) {}

  async pin(userId: string, conversationId: string, messageId: string): Promise<void> {
    const pinned = await this.prisma.$transaction(async (tx) => {
      await this.access.lock(tx, conversationId);
      const membership = await this.access.requireMember(conversationId, userId, tx);
      if (membership.type === 'GROUP' && !hasRole(membership.role, 'ADMIN')) {
        throw insufficientRole();
      }
      // Pins are visible to the other person: not allowed in a blocked direct conversation.
      await this.posting.assertCanPost(userId, membership);
      const message = await tx.message.findFirst({
        where: {
          id: messageId,
          conversationId,
          deletedAt: null,
          threadRootId: null,
          type: { not: 'SYSTEM' },
          ...notExpired(new Date()),
        },
        select: { id: true, pin: { select: { messageId: true } } },
      });
      if (message === null) throw messageNotFound();
      if (message.pin !== null) return false;
      if (
        (await tx.pinnedMessage.count({ where: { conversationId } })) >= MAX_PINS_PER_CONVERSATION
      ) {
        throw new AppException(
          HttpStatus.CONFLICT,
          ErrorCode.PIN_LIMIT_REACHED,
          `A conversation can have at most ${String(MAX_PINS_PER_CONVERSATION)} pinned messages`,
        );
      }
      await tx.pinnedMessage.create({ data: { messageId, conversationId, pinnedById: userId } });
      // `pinned` is part of the message; offline sync finds changes by `updated_at`.
      await tx.message.update({ where: { id: messageId }, data: { updatedAt: new Date() } });
      return true;
    });
    if (pinned)
      this.events.publish('message.pinned', { conversationId, messageId, actorId: userId });
  }

  async unpin(userId: string, conversationId: string, messageId: string): Promise<void> {
    const membership = await this.access.requireMember(conversationId, userId);
    if (membership.type === 'GROUP' && !hasRole(membership.role, 'ADMIN')) throw insufficientRole();
    await this.posting.assertCanPost(userId, membership);
    const removed = await this.prisma.pinnedMessage.deleteMany({
      where: { messageId, conversationId },
    });
    if (removed.count > 0) {
      await this.prisma.message.update({
        where: { id: messageId },
        data: { updatedAt: new Date() },
      });
      this.events.publish('message.unpinned', { conversationId, messageId, actorId: userId });
    }
  }

  /** Newest pin first. */
  async list(userId: string, conversationId: string): Promise<MessageDto[]> {
    const membership = await this.access.requireMember(conversationId, userId);
    const now = new Date();
    const pins = await this.prisma.pinnedMessage.findMany({
      where: {
        conversationId,
        message: { AND: [notExpired(now), shownTo(userId, membership.clearedSeq)] },
      },
      orderBy: { pinnedAt: 'desc' },
      select: { message: { select: MESSAGE_SELECT } },
    });
    return pins.map(({ message }) => toMessageDto(userId, message, this.signer, now));
  }
}

function messageNotFound(): AppException {
  return new AppException(HttpStatus.NOT_FOUND, ErrorCode.MESSAGE_NOT_FOUND, 'Message not found');
}
