import { Injectable } from '@nestjs/common';

import { conversationNotFound } from '../conversations/conversation-access.service';
import type { Message, MessageType, Prisma } from '../generated/prisma/client';

export interface AppendInput {
  conversationId: string;
  senderId: string;
  type: MessageType;
  content?: string | null;
  systemEvent?: Prisma.InputJsonValue;
  clientMessageId?: string | null;
  replyToId?: string | null;
  forwardedFromId?: string | null;
  threadRootId?: string | null;
  /** Show a thread reply in the main conversation too. Ignored outside threads. */
  alsoInChannel?: boolean;
  /**
   * Fail with 404 CONVERSATION_NOT_FOUND unless the sender is a member. Checked after the
   * conversation row lock is taken, so a member removed concurrently cannot post.
   */
  requireSenderMembership?: boolean;
}

/** Structured payloads of SYSTEM messages; clients render them in the user's language. */
export type SystemEvent =
  | { event: 'group_created'; title: string }
  | { event: 'members_added'; userIds: string[] }
  | { event: 'member_removed'; userId: string }
  | { event: 'member_left'; userId: string }
  | { event: 'role_changed'; userId: string; role: string }
  | { event: 'ownership_transferred'; userId: string }
  | { event: 'title_changed'; title: string }
  | { event: 'description_changed' }
  | { event: 'avatar_changed' }
  | { event: 'disappearing_messages_changed'; ttlSeconds: number | null };

/**
 * Appends entries to a conversation's timeline. The only code that allocates sequence numbers.
 *
 * Must run inside a transaction: the `UPDATE conversations … last_seq + 1` takes the conversation
 * row lock, which is held until commit. That serialises concurrent appends to the same
 * conversation (giving a gap-free, total order) while appends to different conversations run in
 * parallel. Keep the surrounding transaction short; the lock is the per-conversation bottleneck.
 */
@Injectable()
export class TimelineService {
  async append(tx: Prisma.TransactionClient, input: AppendInput): Promise<Message> {
    const now = new Date();
    const conversation = await tx.conversation.update({
      where: { id: input.conversationId },
      data: { lastSeq: { increment: 1 }, lastActivityAt: now },
      select: { lastSeq: true, messageTtlSeconds: true },
    });
    const seq = conversation.lastSeq;
    const expiresAt =
      conversation.messageTtlSeconds === null
        ? null
        : new Date(now.getTime() + conversation.messageTtlSeconds * 1000);

    const message = await tx.message.create({
      data: {
        conversationId: input.conversationId,
        seq,
        senderId: input.senderId,
        type: input.type,
        content: input.content ?? null,
        ...(input.systemEvent === undefined ? {} : { systemEvent: input.systemEvent }),
        clientMessageId: input.clientMessageId ?? null,
        replyToId: input.replyToId ?? null,
        forwardedFromId: input.forwardedFromId ?? null,
        threadRootId: input.threadRootId ?? null,
        alsoInChannel: input.alsoInChannel === true && typeof input.threadRootId === 'string',
        expiresAt,
        createdAt: now,
      },
    });

    if (input.threadRootId !== undefined && input.threadRootId !== null) {
      await tx.message.update({
        where: { id: input.threadRootId },
        data: { threadReplyCount: { increment: 1 }, lastThreadReplyAt: now },
      });
    }

    // The sender has obviously seen their own message: it never counts as unread for them.
    const sender = await tx.conversationMember.updateMany({
      where: { conversationId: input.conversationId, userId: input.senderId },
      data: { lastReadSeq: seq, lastDeliveredSeq: seq, lastReadAt: now },
    });
    if (input.requireSenderMembership === true && sender.count === 0) {
      // Throwing rolls the whole append back, including the sequence number.
      throw conversationNotFound();
    }
    return message;
  }

  appendSystem(
    tx: Prisma.TransactionClient,
    conversationId: string,
    actorId: string,
    event: SystemEvent,
  ): Promise<Message> {
    return this.append(tx, {
      conversationId,
      senderId: actorId,
      type: 'SYSTEM',
      systemEvent: event,
    });
  }
}
