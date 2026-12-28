import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import type { ConversationType, MemberRole, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MembershipCache } from './membership.cache';

export interface MembershipContext {
  conversationId: string;
  userId: string;
  role: MemberRole;
  type: ConversationType;
  /** DIRECT only: the other participant. */
  peerId: string | null;
  lastReadSeq: number;
  lastDeliveredSeq: number;
  /** "Clear chat": messages up to this seq are hidden for this member. */
  clearedSeq: number;
}

const ROLE_RANK: Record<MemberRole, number> = { MEMBER: 0, ADMIN: 1, OWNER: 2 };

export function hasRole(actual: MemberRole, minimum: MemberRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[minimum];
}

/** Strictly higher rank: the owner outranks admins, admins outrank members. */
export function outranks(actor: MemberRole, other: MemberRole): boolean {
  return ROLE_RANK[actor] > ROLE_RANK[other];
}

export function directKeyOf(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

export function peerFromDirectKey(directKey: string | null, userId: string): string | null {
  if (directKey === null) return null;
  const [first, second] = directKey.split(':');
  return first === userId ? (second ?? null) : (first ?? null);
}

/**
 * Authorization for everything inside a conversation. A user who is not a member gets
 * 404 CONVERSATION_NOT_FOUND, never 403, so conversation ids cannot be probed (IDOR).
 */
@Injectable()
export class ConversationAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: MembershipCache,
  ) {}

  async requireMember(
    conversationId: string,
    userId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<MembershipContext> {
    const membership = await db.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
      select: {
        role: true,
        lastReadSeq: true,
        lastDeliveredSeq: true,
        clearedSeq: true,
        conversation: { select: { type: true, directKey: true } },
      },
    });
    if (membership === null) {
      throw conversationNotFound();
    }
    return {
      conversationId,
      userId,
      role: membership.role,
      type: membership.conversation.type,
      peerId: peerFromDirectKey(membership.conversation.directKey, userId),
      lastReadSeq: membership.lastReadSeq,
      lastDeliveredSeq: membership.lastDeliveredSeq,
      clearedSeq: membership.clearedSeq,
    };
  }

  async requireGroupRole(
    conversationId: string,
    userId: string,
    minimum: MemberRole,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<MembershipContext> {
    const membership = await this.requireMember(conversationId, userId, db);
    if (membership.type !== 'GROUP') throw notAGroup();
    if (!hasRole(membership.role, minimum)) {
      throw insufficientRole();
    }
    return membership;
  }

  async isMember(conversationId: string, userId: string): Promise<boolean> {
    const row = await this.prisma.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
      select: { userId: true },
    });
    return row !== null;
  }

  /** Current members, for fan-out (cached). Never use it to authorize: see requireMember. */
  async memberIds(conversationId: string): Promise<string[]> {
    return this.cache.memberIds(conversationId, async () => {
      const rows = await this.prisma.conversationMember.findMany({
        where: { conversationId },
        select: { userId: true },
      });
      return rows.map(({ userId }) => userId);
    });
  }

  /** Call after a membership change commits, before publishing its events. */
  async membershipChanged(conversationId: string): Promise<void> {
    await this.cache.invalidate(conversationId);
  }

  /**
   * Serialises membership changes of one conversation (cap checks, the single-owner invariant)
   * by taking its row lock until the transaction ends.
   */
  async lock(tx: Prisma.TransactionClient, conversationId: string): Promise<{ lastSeq: number }> {
    const rows = await tx.$queryRaw<{ last_seq: number }[]>`
      SELECT last_seq FROM conversations WHERE id = ${conversationId}::uuid FOR UPDATE`;
    const row = rows[0];
    if (row === undefined) throw conversationNotFound();
    return { lastSeq: row.last_seq };
  }
}

export function conversationNotFound(): AppException {
  return new AppException(
    HttpStatus.NOT_FOUND,
    ErrorCode.CONVERSATION_NOT_FOUND,
    'Conversation not found',
  );
}

export function insufficientRole(): AppException {
  return new AppException(
    HttpStatus.FORBIDDEN,
    ErrorCode.INSUFFICIENT_GROUP_ROLE,
    'Your role in this group does not allow this action',
  );
}

export function notAGroup(): AppException {
  return new AppException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    ErrorCode.NOT_A_GROUP,
    'This action is only available in group conversations',
  );
}
