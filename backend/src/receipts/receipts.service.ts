import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { notExpired } from '../messages/message.mapper';
import { ReadReceiptPolicy } from '../users/read-receipt.policy';
import type { MessageReceiptsDto, ReadStateDto } from './dto/receipt.dto';

interface PositionRow {
  last_read_seq: number;
  last_delivered_seq: number;
  last_read_at: Date | null;
  last_seq: number;
}

/**
 * Delivery and read receipts as per-member high-water marks: "everything up to seq N".
 *
 * One conditional UPDATE per receipt: it moves forwards only (`… WHERE last_read_seq < N`), is
 * capped at the conversation's latest seq (a client cannot claim to have read the future), and
 * keeps delivered ≥ read. Duplicate, late or out-of-order receipts from several devices are
 * no-ops, not regressions, and cost a single index lookup.
 */
@Injectable()
export class ReceiptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly events: DomainEvents,
    private readonly receipts: ReadReceiptPolicy,
  ) {}

  async markRead(
    userId: string,
    conversationId: string,
    seq: number,
    sessionId: string | null = null,
  ): Promise<ReadStateDto> {
    await this.access.requireMember(conversationId, userId);
    const rows = await this.prisma.$queryRaw<PositionRow[]>`
      UPDATE conversation_members AS m
      SET last_read_seq = LEAST(${seq}::int, c.last_seq),
          last_read_at = now(),
          last_delivered_seq = GREATEST(m.last_delivered_seq, LEAST(${seq}::int, c.last_seq))
      FROM conversations AS c
      WHERE c.id = m.conversation_id
        AND m.conversation_id = ${conversationId}::uuid
        AND m.user_id = ${userId}::uuid
        AND m.last_read_seq < LEAST(${seq}::int, c.last_seq)
      RETURNING m.last_read_seq, m.last_delivered_seq, m.last_read_at, c.last_seq`;
    const advanced = rows[0];
    if (advanced === undefined) return this.state(userId, conversationId);

    this.events.publish('message.read', {
      conversationId,
      userId,
      seq: advanced.last_read_seq,
      readAt: advanced.last_read_at ?? new Date(),
      sessionId,
    });
    return toState(conversationId, advanced);
  }

  async markDelivered(userId: string, conversationId: string, seq: number): Promise<ReadStateDto> {
    await this.access.requireMember(conversationId, userId);
    const rows = await this.prisma.$queryRaw<PositionRow[]>`
      UPDATE conversation_members AS m
      SET last_delivered_seq = LEAST(${seq}::int, c.last_seq)
      FROM conversations AS c
      WHERE c.id = m.conversation_id
        AND m.conversation_id = ${conversationId}::uuid
        AND m.user_id = ${userId}::uuid
        AND m.last_delivered_seq < LEAST(${seq}::int, c.last_seq)
      RETURNING m.last_read_seq, m.last_delivered_seq, m.last_read_at, c.last_seq`;
    const advanced = rows[0];
    if (advanced === undefined) return this.state(userId, conversationId);

    this.events.publish('message.delivered', {
      conversationId,
      userId,
      seq: advanced.last_delivered_seq,
    });
    return toState(conversationId, advanced);
  }

  /** Who has read / received one message, derived from the members' high-water marks. */
  async forMessage(
    userId: string,
    conversationId: string,
    messageId: string,
  ): Promise<MessageReceiptsDto> {
    await this.access.requireMember(conversationId, userId);
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId, ...notExpired(new Date()) },
      select: { seq: true, senderId: true, conversation: { select: { type: true } } },
    });
    if (message === null) {
      throw new AppException(
        HttpStatus.NOT_FOUND,
        ErrorCode.MESSAGE_NOT_FOUND,
        'Message not found',
      );
    }
    const members = await this.prisma.conversationMember.findMany({
      where: { conversationId, userId: { not: message.senderId } },
      select: { userId: true, lastReadSeq: true, lastDeliveredSeq: true, lastReadAt: true },
      orderBy: [{ lastReadAt: { sort: 'desc', nulls: 'last' } }, { userId: 'asc' }],
    });
    // Read times reveal activity: none are shown between users with a block in either direction,
    // and read receipts turned off in a direct conversation show as "delivered" at most.
    const { blocked, readHidden } = await this.receipts.visibility(
      userId,
      message.conversation.type,
      members.map((member) => member.userId),
    );
    const result: MessageReceiptsDto = { read: [], delivered: [], pending: [] };
    for (const member of members) {
      if (blocked.has(member.userId)) continue;
      const canSeeRead = !readHidden.has(member.userId);
      const entry = { userId: member.userId, lastReadAt: canSeeRead ? member.lastReadAt : null };
      if (canSeeRead && member.lastReadSeq >= message.seq) result.read.push(entry);
      else if (member.lastDeliveredSeq >= message.seq) result.delivered.push(entry);
      else result.pending.push(entry);
    }
    return result;
  }

  private async state(userId: string, conversationId: string): Promise<ReadStateDto> {
    const member = await this.prisma.conversationMember.findUniqueOrThrow({
      where: { conversationId_userId: { conversationId, userId } },
      select: {
        lastReadSeq: true,
        lastDeliveredSeq: true,
        lastReadAt: true,
        conversation: { select: { lastSeq: true } },
      },
    });
    return toState(conversationId, {
      last_read_seq: member.lastReadSeq,
      last_delivered_seq: member.lastDeliveredSeq,
      last_read_at: member.lastReadAt,
      last_seq: member.conversation.lastSeq,
    });
  }
}

function toState(conversationId: string, row: PositionRow): ReadStateDto {
  return {
    conversationId,
    lastReadSeq: row.last_read_seq,
    lastDeliveredSeq: row.last_delivered_seq,
    unreadCount: Math.max(0, row.last_seq - row.last_read_seq),
  };
}
