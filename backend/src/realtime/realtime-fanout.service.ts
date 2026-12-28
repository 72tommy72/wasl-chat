import { Injectable, type OnModuleInit } from '@nestjs/common';

import { DomainEvents } from '../common/events/domain-events';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MediaUrlSigner } from '../media/media-url.signer';
import { MESSAGE_SELECT, toMessageDto } from '../messages/message.mapper';
import { BlocksService } from '../users/blocks.service';
import { ContactsService } from '../users/contacts.service';
import { ReadReceiptPolicy } from '../users/read-receipt.policy';
import { RealtimeEmitter } from './realtime.emitter';
import { presenceRoom, ServerEvent } from './realtime.types';

/**
 * Turns committed domain events into realtime pushes. It only reacts to events, so a message
 * reaches sockets strictly after it is persisted, never instead of it.
 */
@Injectable()
export class RealtimeFanoutService implements OnModuleInit {
  constructor(
    private readonly events: DomainEvents,
    private readonly emitter: RealtimeEmitter,
    private readonly access: ConversationAccessService,
    private readonly prisma: PrismaService,
    private readonly signer: MediaUrlSigner,
    private readonly blocks: BlocksService,
    private readonly receipts: ReadReceiptPolicy,
    private readonly contacts: ContactsService,
  ) {}

  onModuleInit(): void {
    this.events.on('message.created', ({ messageId }) =>
      this.pushMessage(messageId, ServerEvent.MESSAGE_CREATED),
    );
    this.events.on('message.updated', ({ messageId }) =>
      this.pushMessage(messageId, ServerEvent.MESSAGE_UPDATED),
    );
    this.events.on('message.deleted', async ({ conversationId, messageId, seq }) => {
      this.emitter.toUsers(
        await this.access.memberIds(conversationId),
        ServerEvent.MESSAGE_DELETED,
        {
          conversationId,
          messageId,
          seq,
        },
      );
    });

    for (const [event, name] of [
      ['reaction.added', ServerEvent.REACTION_ADDED],
      ['reaction.removed', ServerEvent.REACTION_REMOVED],
    ] as const) {
      this.events.on(event, async ({ conversationId, messageId, userId, emoji }) => {
        this.emitter.toUsers(await this.access.memberIds(conversationId), name, {
          conversationId,
          messageId,
          userId,
          emoji,
        });
      });
    }
    for (const [event, name] of [
      ['message.pinned', ServerEvent.MESSAGE_PINNED],
      ['message.unpinned', ServerEvent.MESSAGE_UNPINNED],
    ] as const) {
      this.events.on(event, async ({ conversationId, messageId, actorId }) => {
        this.emitter.toUsers(await this.access.memberIds(conversationId), name, {
          conversationId,
          messageId,
          actorId,
        });
      });
    }

    this.events.on('conversation.created', ({ conversationId, memberIds }) => {
      this.emitter.toUsers(memberIds, ServerEvent.CONVERSATION_CREATED, { conversationId });
    });
    this.events.on('conversation.updated', async ({ conversationId, changes }) => {
      this.emitter.toUsers(
        await this.access.memberIds(conversationId),
        ServerEvent.CONVERSATION_UPDATED,
        { conversationId, changes },
      );
    });
    this.events.on('conversation.members-added', async ({ conversationId, userIds }) => {
      this.emitter.toUsers(
        await this.access.memberIds(conversationId),
        ServerEvent.CONVERSATION_MEMBERS_ADDED,
        { conversationId, userIds },
      );
    });
    this.events.on('conversation.member-removed', async ({ conversationId, userId, reason }) => {
      // The removed user is no longer a member but must learn about it too.
      const remaining = await this.access.memberIds(conversationId);
      this.emitter.toUsers([...remaining, userId], ServerEvent.CONVERSATION_MEMBER_REMOVED, {
        conversationId,
        userId,
        reason,
      });
      await this.endLostContacts(userId, remaining);
    });
    this.events.on('conversation.member-role-changed', async ({ conversationId, userId, role }) => {
      this.emitter.toUsers(
        await this.access.memberIds(conversationId),
        ServerEvent.CONVERSATION_MEMBER_ROLE_CHANGED,
        { conversationId, userId, role },
      );
    });

    this.events.on('message.read', async ({ conversationId, userId, seq, readAt, sessionId }) => {
      const others = await this.readRecipients(conversationId, userId);
      this.emitter.toUsers(others, ServerEvent.RECEIPT_READ, {
        conversationId,
        userId,
        seq,
        readAt,
      });
      this.emitter.toUserExceptSession(userId, sessionId, ServerEvent.READ_STATE, {
        conversationId,
        lastReadSeq: seq,
      });
    });
    this.events.on('message.delivered', async ({ conversationId, userId, seq }) => {
      const others = await this.receiptRecipients(conversationId, userId);
      this.emitter.toUsers(others, ServerEvent.RECEIPT_DELIVERED, { conversationId, userId, seq });
    });

    // A block ends presence subscriptions in both directions immediately.
    this.events.on('user.blocked', ({ blockerId, blockedId }) => {
      this.emitter.removeUserFromRoom(blockerId, presenceRoom(blockedId));
      this.emitter.removeUserFromRoom(blockedId, presenceRoom(blockerId));
    });

    this.events.on('session.revoked', ({ userId, sessionIds, reason }) => {
      this.emitter.endSessions(sessionIds, reason);
      // The user's remaining devices refresh their "signed-in devices" list.
      this.emitter.toUsers([userId], ServerEvent.SESSIONS_CHANGED, { reason });
    });
    this.events.on('session.created', ({ userId, sessionId }) => {
      this.emitter.toUserExceptSession(userId, sessionId, ServerEvent.SESSIONS_CHANGED, {
        reason: 'SIGNED_IN',
      });
    });

    // Per-user state that other devices of the same user must mirror.
    this.events.on('notifications.read', ({ userId, notificationIds, sessionId }) => {
      this.emitter.toUserExceptSession(userId, sessionId, ServerEvent.NOTIFICATIONS_READ, {
        notificationIds,
      });
    });
    this.events.on('conversation.muted', ({ conversationId, userId, mutedUntil, sessionId }) => {
      this.emitter.toUserExceptSession(userId, sessionId, ServerEvent.CONVERSATION_MUTE_CHANGED, {
        conversationId,
        mutedUntil,
      });
    });
    this.events.on('message.hidden', ({ conversationId, messageId, userId, sessionId }) => {
      this.emitter.toUserExceptSession(userId, sessionId, ServerEvent.MESSAGE_HIDDEN, {
        conversationId,
        messageId,
      });
    });
    this.events.on('conversation.cleared', ({ conversationId, userId, clearedSeq, sessionId }) => {
      this.emitter.toUserExceptSession(userId, sessionId, ServerEvent.CONVERSATION_CLEARED, {
        conversationId,
        clearedSeq,
      });
    });
    this.events.on(
      'conversation.draft-updated',
      ({ conversationId, userId, draft, draftUpdatedAt, sessionId }) => {
        this.emitter.toUserExceptSession(userId, sessionId, ServerEvent.CONVERSATION_DRAFT, {
          conversationId,
          draft,
          draftUpdatedAt,
        });
      },
    );
  }

  /**
   * Presence is for contacts only. When leaving a conversation ends the last one two users
   * shared, their presence subscriptions to each other end too, in both directions.
   */
  private async endLostContacts(userId: string, formerPeers: string[]): Promise<void> {
    if (formerPeers.length === 0) return;
    const still = new Set(await this.contacts.visibleTo(userId, formerPeers));
    for (const peerId of formerPeers) {
      if (peerId === userId || still.has(peerId)) continue;
      this.emitter.removeUserFromRoom(userId, presenceRoom(peerId));
      this.emitter.removeUserFromRoom(peerId, presenceRoom(userId));
    }
  }

  /** Other members who may see the reader's read position (ReadReceiptPolicy). */
  private async readRecipients(conversationId: string, readerId: string): Promise<string[]> {
    const [memberIds, conversation] = await Promise.all([
      this.access.memberIds(conversationId),
      this.prisma.conversation.findUnique({
        where: { id: conversationId },
        select: { type: true },
      }),
    ]);
    const others = memberIds.filter((id) => id !== readerId);
    if (conversation === null || others.length === 0) return [];
    const { readHidden } = await this.receipts.visibility(readerId, conversation.type, others);
    return readHidden.size === 0 ? others : others.filter((id) => !readHidden.has(id));
  }

  /** Other members, minus anyone with a block relation to the reader (read times are activity). */
  private async receiptRecipients(conversationId: string, userId: string): Promise<string[]> {
    const others = (await this.access.memberIds(conversationId)).filter((id) => id !== userId);
    const hidden = await this.blocks.relatedBlocks(userId, others);
    return hidden.size === 0 ? others : others.filter((id) => !hidden.has(id));
  }

  /**
   * Members who removed this message for themselves ("delete for me", "clear chat"): an edit
   * or a reaction must not bring it back on their devices.
   */
  private async removedFor(
    messageId: string,
    conversationId: string,
    seq: number,
  ): Promise<Set<string>> {
    const [hides, cleared] = await Promise.all([
      this.prisma.messageHide.findMany({ where: { messageId }, select: { userId: true } }),
      this.prisma.conversationMember.findMany({
        where: { conversationId, clearedSeq: { gte: seq } },
        select: { userId: true },
      }),
    ]);
    return new Set([...hides, ...cleared].map(({ userId }) => userId));
  }

  /**
   * The sender's copy includes their `clientMessageId` (so their other devices can replace the
   * optimistic placeholder); everyone else gets the message without it.
   */
  private async pushMessage(messageId: string, event: string): Promise<void> {
    const row = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: MESSAGE_SELECT,
    });
    if (row === null) return;
    // A new message cannot be hidden yet; only updates can concern someone who removed it.
    const hiding =
      event === ServerEvent.MESSAGE_CREATED
        ? new Set<string>()
        : await this.removedFor(row.id, row.conversationId, row.seq);
    const memberIds = (await this.access.memberIds(row.conversationId)).filter(
      (id) => !hiding.has(id),
    );
    const others = memberIds.filter((id) => id !== row.senderId);
    const now = new Date();
    if (memberIds.includes(row.senderId)) {
      this.emitter.toUsers([row.senderId], event, {
        message: toMessageDto(row.senderId, row, this.signer, now),
      });
    }
    this.emitter.toUsers(others, event, { message: toMessageDto('', row, this.signer, now) });
  }
}
