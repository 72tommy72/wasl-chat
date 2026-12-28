import { HttpStatus, Injectable, type OnModuleInit } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { AppException, ErrorCode, type ErrorDetail } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  isTimeIdCursor,
  toPage,
  type Page,
} from '../common/pagination/cursor';
import type { MemberRole, MessageType, Prisma } from '../generated/prisma/client';
import { uniqueViolation } from '../infrastructure/prisma/prisma-errors';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { JobQueues } from '../jobs/job-queues.service';
import { JobHandlers } from '../jobs/job-workers.service';
import { truncate } from '../messages/message.mapper';
import { TimelineService } from '../timeline/timeline.service';
import { BlocksService } from '../users/blocks.service';
import { ReadReceiptPolicy, type ReceiptVisibility } from '../users/read-receipt.policy';
import { PUBLIC_USER_SELECT, toPublicUserDto, type PublicUserDto } from '../users/dto/user.dto';
import {
  ConversationAccessService,
  conversationNotFound,
  directKeyOf,
  hasRole,
  insufficientRole,
  notAGroup,
  peerFromDirectKey,
} from './conversation-access.service';
import {
  conversationAvatarUrl,
  MAX_GROUP_MEMBERS,
  type ConversationDetailDto,
  type ConversationDto,
  type MemberDto,
  type MessagePreviewDto,
  type UpdateConversationDto,
} from './dto/conversation.dto';

/**
 * Never add `_count` here: Prisma aggregates the whole related table before joining
 * (docs/performance.md, finding 1). Member counts come from `memberCounts()`.
 */
const CONVERSATION_SELECT = {
  id: true,
  type: true,
  title: true,
  description: true,
  avatarKey: true,
  directKey: true,
  lastSeq: true,
  lastActivityAt: true,
  messageTtlSeconds: true,
  createdAt: true,
} as const satisfies Prisma.ConversationSelect;

const MEMBER_SELECT = {
  role: true,
  joinedAt: true,
  lastReadSeq: true,
  lastDeliveredSeq: true,
  user: { select: PUBLIC_USER_SELECT },
} as const satisfies Prisma.ConversationMemberSelect;

type ConversationRow = Prisma.ConversationGetPayload<{ select: typeof CONVERSATION_SELECT }>;
type MemberRow = Prisma.ConversationMemberGetPayload<{ select: typeof MEMBER_SELECT }>;

/** The viewer's own membership fields shown on a conversation. */
const VIEWER_MEMBERSHIP_SELECT = {
  role: true,
  lastReadSeq: true,
  mutedUntil: true,
  folder: true,
  draft: true,
  draftUpdatedAt: true,
  clearedSeq: true,
} as const satisfies Prisma.ConversationMemberSelect;

type ViewerMembership = Prisma.ConversationMemberGetPayload<{
  select: typeof VIEWER_MEMBERSHIP_SELECT;
}>;

interface PreviewRow {
  conversation_id: string;
  id: string;
  seq: number;
  sender_id: string;
  type: MessageType;
  content: string | null;
  system_event: Record<string, unknown> | null;
  deleted_at: Date | null;
  created_at: Date;
}

export interface CreateGroupInput {
  title: string;
  description?: string | undefined;
  memberIds: string[];
}

/**
 * Direct and group conversations: creation, the conversation list, and membership management.
 *
 * Every membership change runs in a transaction that first takes the conversation's row lock
 * ({@link ConversationAccessService.lock}) and only then reads the memberships it decides on, so
 * concurrent changes cannot break the invariants (one owner, member cap, role checks). Domain
 * events are published after commit.
 */
@Injectable()
export class ConversationsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly blocks: BlocksService,
    private readonly receipts: ReadReceiptPolicy,
    private readonly timeline: TimelineService,
    private readonly events: DomainEvents,
    private readonly queues: JobQueues,
    private readonly handlers: JobHandlers,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(ConversationsService.name);
  }

  onModuleInit(): void {
    this.handlers.register('maintenance', 'leave-groups', ({ userId }) =>
      this.leaveAllGroups(userId),
    );
    // Durable: a crash right after the deactivation commits does not skip it (retried job).
    this.events.on('user.status-changed', async ({ userId, status }) => {
      if (status !== 'DEACTIVATED') return;
      const queued = await this.queues.add(
        'maintenance',
        'leave-groups',
        { userId },
        { jobId: `leave-groups-${userId}` },
      );
      if (!queued) await this.leaveAllGroups(userId);
    });
  }

  // ─── Creation ──────────────────────────────────────────────────────────────────────────

  /**
   * Opens the direct conversation with another user, creating it on first use. There is at most
   * one per pair (unique `direct_key`), also under concurrent requests from both sides.
   */
  async openDirect(
    userId: string,
    otherId: string,
  ): Promise<{ conversation: ConversationDetailDto; created: boolean }> {
    if (userId === otherId) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.CANNOT_MESSAGE_SELF,
        'You cannot start a conversation with yourself',
      );
    }
    const directKey = directKeyOf(userId, otherId);
    const existing = await this.prisma.conversation.findUnique({
      where: { directKey },
      select: { id: true },
    });
    // An existing conversation is history the caller already has; blocks only stop new ones
    // (and sending, which the messages module checks).
    if (existing !== null) {
      return { conversation: await this.get(userId, existing.id), created: false };
    }

    const other = await this.prisma.user.findUnique({
      where: { id: otherId },
      select: { status: true },
    });
    if (other === null || other.status === 'DEACTIVATED') {
      throw new AppException(HttpStatus.NOT_FOUND, ErrorCode.USER_NOT_FOUND, 'User not found');
    }
    await this.blocks.assertNotBlocked(userId, otherId);

    let conversationId: string;
    try {
      const conversation = await this.prisma.conversation.create({
        data: {
          type: 'DIRECT',
          directKey,
          createdById: userId,
          members: { create: [{ userId }, { userId: otherId }] },
        },
        select: { id: true },
      });
      conversationId = conversation.id;
    } catch (error: unknown) {
      if (uniqueViolation(error) !== 'conversations_direct_key_key') throw error;
      // Lost the race against a concurrent request for the same pair: use the winner's row.
      const winner = await this.prisma.conversation.findUniqueOrThrow({
        where: { directKey },
        select: { id: true },
      });
      return { conversation: await this.get(userId, winner.id), created: false };
    }
    await this.access.membershipChanged(conversationId);
    this.events.publish('conversation.created', {
      conversationId,
      actorId: userId,
      memberIds: [userId, otherId],
    });
    return { conversation: await this.get(userId, conversationId), created: true };
  }

  async createGroup(userId: string, input: CreateGroupInput): Promise<ConversationDetailDto> {
    const memberIds = [...new Set(input.memberIds)].filter((id) => id !== userId);
    if (memberIds.length + 1 > MAX_GROUP_MEMBERS) throw groupFull();
    await this.assertAddable(userId, memberIds);

    const conversationId = await this.prisma.$transaction(async (tx) => {
      const conversation = await tx.conversation.create({
        data: {
          type: 'GROUP',
          title: input.title,
          description: emptyToNull(input.description),
          createdById: userId,
          members: {
            create: [
              { userId, role: 'OWNER' },
              ...memberIds.map((memberId) => ({ userId: memberId })),
            ],
          },
        },
        select: { id: true },
      });
      await this.timeline.appendSystem(tx, conversation.id, userId, {
        event: 'group_created',
        title: input.title,
      });
      return conversation.id;
    });

    await this.access.membershipChanged(conversationId);
    this.events.publish('conversation.created', {
      conversationId,
      actorId: userId,
      memberIds: [userId, ...memberIds],
    });
    return this.get(userId, conversationId);
  }

  // ─── Reading ───────────────────────────────────────────────────────────────────────────

  /** My conversations, most recently active first. */
  async list(
    userId: string,
    cursor: string | undefined,
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<Page<ConversationDto>> {
    const after = cursor === undefined ? undefined : decodeCursor(cursor, isTimeIdCursor);
    const rows = await this.prisma.conversationMember.findMany({
      where: {
        userId,
        ...(after === undefined
          ? {}
          : {
              OR: [
                { conversation: { lastActivityAt: { lt: new Date(after.t) } } },
                {
                  conversation: { lastActivityAt: new Date(after.t) },
                  conversationId: { lt: after.i },
                },
              ],
            }),
      },
      orderBy: [{ conversation: { lastActivityAt: 'desc' } }, { conversationId: 'desc' }],
      take: limit + 1,
      select: {
        ...VIEWER_MEMBERSHIP_SELECT,
        conversation: { select: CONVERSATION_SELECT },
      },
    });

    const page = toPage(
      rows,
      limit,
      (row) => row,
      (row) => ({ t: row.conversation.lastActivityAt.toISOString(), i: row.conversation.id }),
    );
    return { data: await this.hydrate(userId, page.data), page: page.page };
  }

  /** List items for the given conversations of the viewer, in the given order (search results). */
  async summaries(userId: string, conversationIds: string[]): Promise<ConversationDto[]> {
    if (conversationIds.length === 0) return [];
    const rows = await this.prisma.conversationMember.findMany({
      where: { userId, conversationId: { in: conversationIds } },
      select: {
        ...VIEWER_MEMBERSHIP_SELECT,
        conversation: { select: CONVERSATION_SELECT },
      },
    });
    const order = new Map(conversationIds.map((id, index) => [id, index]));
    rows.sort((a, b) => (order.get(a.conversation.id) ?? 0) - (order.get(b.conversation.id) ?? 0));
    return this.hydrate(userId, rows);
  }

  async get(userId: string, conversationId: string): Promise<ConversationDetailDto> {
    const membership = await this.prisma.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
      select: {
        ...VIEWER_MEMBERSHIP_SELECT,
        conversation: {
          select: {
            ...CONVERSATION_SELECT,
            members: { select: MEMBER_SELECT, orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }] },
          },
        },
      },
    });
    if (membership === null) throw conversationNotFound();

    const { members, ...conversation } = membership.conversation;
    const visibility = await this.receipts.visibility(
      userId,
      conversation.type,
      members.map(({ user }) => user.id),
    );
    const memberDtos = members.map((member) => toMemberDto(member, visibility));
    const peerId = peerFromDirectKey(conversation.directKey, userId);
    const peer = memberDtos.find(({ user }) => user.id === peerId)?.user ?? null;
    const [preview] = await this.previews(userId, [conversation.id]);

    return Object.assign(
      toConversationDto(conversation, membership, peer, preview ?? null, members.length),
      { members: memberDtos },
    );
  }

  // ─── Settings ──────────────────────────────────────────────────────────────────────────

  /**
   * Title and description: groups only, admins and owner. Disappearing messages: any member of a
   * direct conversation, admins and owner in groups. Every effective change leaves a SYSTEM
   * message in the timeline; a request that changes nothing is a no-op.
   */
  async update(
    userId: string,
    conversationId: string,
    dto: UpdateConversationDto,
  ): Promise<ConversationDetailDto> {
    const changes = await this.prisma.$transaction(async (tx) => {
      await this.access.lock(tx, conversationId);
      const me = await this.access.requireMember(conversationId, userId, tx);
      const wantsGroupFields = dto.title !== undefined || dto.description !== undefined;
      if (wantsGroupFields && me.type !== 'GROUP') throw notAGroup();
      if (me.type === 'GROUP' && !hasRole(me.role, 'ADMIN')) throw insufficientRole();

      const current = await tx.conversation.findUniqueOrThrow({
        where: { id: conversationId },
        select: { title: true, description: true, messageTtlSeconds: true },
      });
      const data: Prisma.ConversationUpdateInput = {};
      const changed: string[] = [];
      if (dto.title !== undefined && dto.title !== current.title) {
        data.title = dto.title;
        changed.push('title');
      }
      const description = dto.description === undefined ? undefined : emptyToNull(dto.description);
      if (description !== undefined && description !== current.description) {
        data.description = description;
        changed.push('description');
      }
      if (
        dto.messageTtlSeconds !== undefined &&
        dto.messageTtlSeconds !== current.messageTtlSeconds
      ) {
        data.messageTtlSeconds = dto.messageTtlSeconds;
        changed.push('messageTtlSeconds');
      }
      if (changed.length === 0) return changed;

      await tx.conversation.update({ where: { id: conversationId }, data });
      if (data.title !== undefined) {
        await this.timeline.appendSystem(tx, conversationId, userId, {
          event: 'title_changed',
          title: dto.title ?? '',
        });
      }
      if (changed.includes('description')) {
        await this.timeline.appendSystem(tx, conversationId, userId, {
          event: 'description_changed',
        });
      }
      if (changed.includes('messageTtlSeconds')) {
        await this.timeline.appendSystem(tx, conversationId, userId, {
          event: 'disappearing_messages_changed',
          ttlSeconds: dto.messageTtlSeconds ?? null,
        });
      }
      return changed;
    });

    if (changes.length > 0) {
      this.events.publish('conversation.updated', { conversationId, actorId: userId, changes });
    }
    return this.get(userId, conversationId);
  }

  /** Mutes notifications for me until the given time (null, or a past time, unmutes). */
  async mute(
    userId: string,
    conversationId: string,
    until: Date | null,
    sessionId: string | null = null,
  ): Promise<void> {
    await this.access.requireMember(conversationId, userId);
    const mutedUntil = until !== null && until.getTime() > Date.now() ? until : null;
    await this.prisma.conversationMember.update({
      where: { conversationId_userId: { conversationId, userId } },
      data: { mutedUntil },
    });
    this.events.publish('conversation.muted', { conversationId, userId, mutedUntil, sessionId });
  }

  /** Files the conversation under one of my folders, or takes it out (null). Private to me. */
  async setFolder(userId: string, conversationId: string, folder: 'WORK' | null): Promise<void> {
    await this.access.requireMember(conversationId, userId);
    await this.prisma.conversationMember.update({
      where: { conversationId_userId: { conversationId, userId } },
      data: { folder },
    });
  }

  /** Saves (or clears, with empty text) my draft; my other devices get it in realtime. */
  async setDraft(
    userId: string,
    conversationId: string,
    content: string,
    sessionId: string | null = null,
  ): Promise<void> {
    await this.access.requireMember(conversationId, userId);
    const draft = content.trim() === '' ? null : content;
    const draftUpdatedAt = new Date();
    await this.prisma.conversationMember.update({
      where: { conversationId_userId: { conversationId, userId } },
      data: { draft, draftUpdatedAt },
    });
    this.events.publish('conversation.draft-updated', {
      conversationId,
      userId,
      draft,
      draftUpdatedAt,
      sessionId,
    });
  }

  /**
   * "Clear chat": hides every message so far for me only (all my devices); new messages show
   * as usual. Never moves backwards, so a stale retry cannot bring messages back.
   */
  async clearHistory(
    userId: string,
    conversationId: string,
    sessionId: string | null = null,
  ): Promise<{ conversationId: string; clearedSeq: number }> {
    await this.access.requireMember(conversationId, userId);
    const rows = await this.prisma.$queryRaw<{ cleared_seq: number }[]>`
      UPDATE conversation_members AS cm
      SET cleared_seq = GREATEST(cm.cleared_seq, c.last_seq), cleared_at = now()
      FROM conversations AS c
      WHERE c.id = cm.conversation_id
        AND cm.conversation_id = ${conversationId}::uuid
        AND cm.user_id = ${userId}::uuid
      RETURNING cm.cleared_seq`;
    const clearedSeq = rows[0]?.cleared_seq;
    if (clearedSeq === undefined) throw conversationNotFound();
    this.events.publish('conversation.cleared', { conversationId, userId, clearedSeq, sessionId });
    return { conversationId, clearedSeq };
  }

  // ─── Membership ────────────────────────────────────────────────────────────────────────

  /** Admins and owner. Users who are already members are skipped (idempotent). */
  async addMembers(
    actorId: string,
    conversationId: string,
    userIds: string[],
  ): Promise<ConversationDetailDto> {
    const added = await this.prisma.$transaction(async (tx) => {
      const { lastSeq } = await this.access.lock(tx, conversationId);
      await this.access.requireGroupRole(conversationId, actorId, 'ADMIN', tx);

      const current = await tx.conversationMember.findMany({
        where: { conversationId },
        select: { userId: true },
      });
      const existing = new Set(current.map((member) => member.userId));
      const fresh = [...new Set(userIds)].filter((id) => !existing.has(id));
      if (fresh.length === 0) return fresh;

      if (current.length + fresh.length > MAX_GROUP_MEMBERS) throw groupFull();
      await this.assertAddable(actorId, fresh, tx);
      // New members start "caught up": history is visible, but not counted as unread.
      await tx.conversationMember.createMany({
        data: fresh.map((userId) => ({
          conversationId,
          userId,
          lastReadSeq: lastSeq,
          lastDeliveredSeq: lastSeq,
        })),
      });
      await this.timeline.appendSystem(tx, conversationId, actorId, {
        event: 'members_added',
        userIds: fresh,
      });
      return fresh;
    });

    if (added.length > 0) {
      await this.access.membershipChanged(conversationId);
      this.events.publish('conversation.members-added', {
        conversationId,
        actorId,
        userIds: added,
      });
    }
    return this.get(actorId, conversationId);
  }

  /**
   * Admins remove members; the owner removes anyone. Nobody removes the owner. Removing yourself
   * is leaving.
   */
  async removeMember(actorId: string, conversationId: string, targetId: string): Promise<void> {
    if (actorId === targetId) {
      await this.leave(actorId, conversationId);
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      await this.access.lock(tx, conversationId);
      const actor = await this.access.requireGroupRole(conversationId, actorId, 'ADMIN', tx);
      const target = await this.findMember(tx, conversationId, targetId);
      // Strictly higher rank required: an admin cannot remove another admin.
      if (hasRole(target.role, actor.role)) throw insufficientRole();

      await tx.conversationMember.delete({
        where: { conversationId_userId: { conversationId, userId: targetId } },
      });
      await this.timeline.appendSystem(tx, conversationId, actorId, {
        event: 'member_removed',
        userId: targetId,
      });
    });
    await this.access.membershipChanged(conversationId);
    this.events.publish('conversation.member-removed', {
      conversationId,
      actorId,
      userId: targetId,
      reason: 'removed',
    });
  }

  /** Owner only: promote to or demote from admin. The owner role moves only by transfer. */
  async changeRole(
    actorId: string,
    conversationId: string,
    targetId: string,
    role: 'ADMIN' | 'MEMBER',
  ): Promise<MemberDto> {
    const changed = await this.prisma.$transaction(async (tx) => {
      await this.access.lock(tx, conversationId);
      await this.access.requireGroupRole(conversationId, actorId, 'OWNER', tx);
      if (targetId === actorId) throw ownershipTransferRequired();
      const target = await this.findMember(tx, conversationId, targetId);
      if (target.role === role) return false;

      await tx.conversationMember.update({
        where: { conversationId_userId: { conversationId, userId: targetId } },
        data: { role },
      });
      await this.timeline.appendSystem(tx, conversationId, actorId, {
        event: 'role_changed',
        userId: targetId,
        role,
      });
      return true;
    });

    if (changed) {
      this.events.publish('conversation.member-role-changed', {
        conversationId,
        actorId,
        userId: targetId,
        role,
      });
    }
    return this.getMember(actorId, conversationId, targetId);
  }

  /** Owner only. The previous owner stays in the group as an admin. */
  async transferOwnership(
    actorId: string,
    conversationId: string,
    targetId: string,
  ): Promise<ConversationDetailDto> {
    const transferred = await this.prisma.$transaction(async (tx) => {
      await this.access.lock(tx, conversationId);
      await this.access.requireGroupRole(conversationId, actorId, 'OWNER', tx);
      if (targetId === actorId) return false;
      await this.findMember(tx, conversationId, targetId);

      await tx.conversationMember.update({
        where: { conversationId_userId: { conversationId, userId: targetId } },
        data: { role: 'OWNER' },
      });
      await tx.conversationMember.update({
        where: { conversationId_userId: { conversationId, userId: actorId } },
        data: { role: 'ADMIN' },
      });
      await this.timeline.appendSystem(tx, conversationId, actorId, {
        event: 'ownership_transferred',
        userId: targetId,
      });
      return true;
    });

    if (transferred) {
      this.events.publish('conversation.member-role-changed', {
        conversationId,
        actorId,
        userId: targetId,
        role: 'OWNER',
      });
      this.events.publish('conversation.member-role-changed', {
        conversationId,
        actorId,
        userId: actorId,
        role: 'ADMIN',
      });
    }
    return this.get(actorId, conversationId);
  }

  /**
   * Leaves a group. When the owner leaves, ownership passes to the longest-standing admin, or
   * else the longest-standing member. The last member leaving leaves an empty group behind: its
   * history stays available to moderation (reports reference its messages).
   */
  async leave(userId: string, conversationId: string): Promise<void> {
    const successor = await this.prisma.$transaction(async (tx) => {
      await this.access.lock(tx, conversationId);
      const me = await this.access.requireMember(conversationId, userId, tx);
      if (me.type !== 'GROUP') throw notAGroup();

      let next: string | null = null;
      if (me.role === 'OWNER') {
        next = await this.successorOf(tx, conversationId, userId);
        if (next !== null) {
          await tx.conversationMember.update({
            where: { conversationId_userId: { conversationId, userId: next } },
            data: { role: 'OWNER' },
          });
        }
      }
      await tx.conversationMember.delete({
        where: { conversationId_userId: { conversationId, userId } },
      });
      await this.timeline.appendSystem(tx, conversationId, userId, {
        event: 'member_left',
        userId,
      });
      if (next !== null) {
        await this.timeline.appendSystem(tx, conversationId, userId, {
          event: 'ownership_transferred',
          userId: next,
        });
      }
      return next;
    });

    await this.access.membershipChanged(conversationId);
    this.events.publish('conversation.member-removed', {
      conversationId,
      actorId: userId,
      userId,
      reason: 'left',
    });
    if (successor !== null) {
      this.events.publish('conversation.member-role-changed', {
        conversationId,
        actorId: userId,
        userId: successor,
        role: 'OWNER',
      });
    }
  }

  /**
   * A deactivated account leaves all its groups (direct conversations keep it, shown as
   * "Deleted account"). Idempotent; runs as a `maintenance` job after the deactivation commits.
   */
  async leaveAllGroups(userId: string): Promise<void> {
    const groups = await this.prisma.conversationMember.findMany({
      where: { userId, conversation: { type: 'GROUP' } },
      select: { conversationId: true },
    });
    // One at a time: each leave holds a conversation lock; there is no hurry.
    let failures = 0;
    for (const { conversationId } of groups) {
      try {
        await this.leave(userId, conversationId);
      } catch (error: unknown) {
        if (error instanceof AppException && error.code === ErrorCode.CONVERSATION_NOT_FOUND) {
          continue; // Already left concurrently.
        }
        failures += 1;
        this.logger.error({ err: error, userId, conversationId }, 'Failed to leave group');
      }
    }
    // Fail the job so it is retried; groups already left are skipped next time.
    if (failures > 0) throw new Error(`Could not leave ${String(failures)} group(s)`);
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────────────────

  private async getMember(
    viewerId: string,
    conversationId: string,
    userId: string,
  ): Promise<MemberDto> {
    const member = await this.prisma.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
      select: { ...MEMBER_SELECT, conversation: { select: { type: true } } },
    });
    if (member === null) throw memberNotFound();
    return toMemberDto(
      member,
      await this.receipts.visibility(viewerId, member.conversation.type, [userId]),
    );
  }

  private async findMember(
    tx: Prisma.TransactionClient,
    conversationId: string,
    userId: string,
  ): Promise<{ role: MemberRole }> {
    const member = await tx.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
      select: { role: true },
    });
    if (member === null) throw memberNotFound();
    return member;
  }

  private async successorOf(
    tx: Prisma.TransactionClient,
    conversationId: string,
    leavingId: string,
  ): Promise<string | null> {
    const seniority = [{ joinedAt: 'asc' as const }, { userId: 'asc' as const }];
    const admin = await tx.conversationMember.findFirst({
      where: { conversationId, userId: { not: leavingId }, role: 'ADMIN' },
      orderBy: seniority,
      select: { userId: true },
    });
    if (admin !== null) return admin.userId;
    const member = await tx.conversationMember.findFirst({
      where: { conversationId, userId: { not: leavingId } },
      orderBy: seniority,
      select: { userId: true },
    });
    return member?.userId ?? null;
  }

  /** Users added to a group must exist, not be deactivated, and have no block with the actor. */
  private async assertAddable(
    actorId: string,
    userIds: string[],
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    if (userIds.length === 0) return;
    const found = await db.user.findMany({
      where: { id: { in: userIds }, status: { not: 'DEACTIVATED' } },
      select: { id: true },
    });
    if (found.length !== userIds.length) {
      const ok = new Set(found.map(({ id }) => id));
      const details: ErrorDetail[] = userIds
        .filter((id) => !ok.has(id))
        .map((id) => ({ field: 'userIds', rule: 'userExists', message: `User ${id} not found` }));
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.INVALID_MEMBERS,
        'Some users cannot be added',
        details,
      );
    }
    const blocked = await this.blocks.relatedBlocks(actorId, userIds);
    if (blocked.size > 0) {
      // Which users is not disclosed: that would reveal who blocked the actor.
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.USER_BLOCKED,
        'You cannot add some of these users',
      );
    }
  }

  /** Conversation list items with a fixed number of queries, whatever the page size. */
  private async hydrate(
    viewerId: string,
    rows: (ViewerMembership & { conversation: ConversationRow })[],
  ): Promise<ConversationDto[]> {
    const peerIds = rows
      .map(({ conversation }) => peerFromDirectKey(conversation.directKey, viewerId))
      .filter((id): id is string => id !== null);
    const withMessages = rows
      .filter(({ conversation }) => conversation.lastSeq > 0)
      .map(({ conversation }) => conversation.id);

    const [peers, blocked, previews, memberCounts] = await Promise.all([
      peerIds.length === 0
        ? Promise.resolve([])
        : this.prisma.user.findMany({
            where: { id: { in: peerIds } },
            select: PUBLIC_USER_SELECT,
          }),
      this.blocks.relatedBlocks(viewerId, peerIds),
      this.previews(viewerId, withMessages),
      this.memberCounts(rows.map(({ conversation }) => conversation.id)),
    ]);
    const peerById = new Map(
      peers.map((peer) => [peer.id, toPublicUserDto(peer, { hideLastSeen: blocked.has(peer.id) })]),
    );
    const previewByConversation = new Map(
      previews.map((preview) => [preview.conversationId, preview]),
    );

    return rows.map((row) => {
      const peerId = peerFromDirectKey(row.conversation.directKey, viewerId);
      return toConversationDto(
        row.conversation,
        row,
        peerId === null ? null : (peerById.get(peerId) ?? null),
        previewByConversation.get(row.conversation.id) ?? null,
        memberCounts.get(row.conversation.id) ?? 0,
      );
    });
  }

  /**
   * Member counts of the given conversations, one index range each. (Prisma's relation `_count`
   * aggregates the whole conversation_members table before joining: O(all memberships) per
   * conversation list, measured at 30 ms with 100k memberships and growing with the table.)
   */
  private async memberCounts(conversationIds: string[]): Promise<Map<string, number>> {
    if (conversationIds.length === 0) return new Map();
    const groups = await this.prisma.conversationMember.groupBy({
      by: ['conversationId'],
      where: { conversationId: { in: conversationIds } },
      _count: { _all: true },
    });
    return new Map(groups.map((group) => [group.conversationId, group._count._all]));
  }

  /**
   * The latest visible main-timeline message of each conversation (thread replies and expired
   * messages excluded). One index walk backwards over (conversation_id, seq) per conversation.
   */
  /** The latest message of each conversation that the viewer has not removed for themselves. */
  private async previews(
    viewerId: string,
    conversationIds: string[],
  ): Promise<(MessagePreviewDto & { conversationId: string })[]> {
    if (conversationIds.length === 0) return [];
    const rows = await this.prisma.$queryRaw<PreviewRow[]>`
      SELECT m.conversation_id, m.id, m.seq, m.sender_id, m.type::text AS type, m.content,
             m.system_event, m.deleted_at, m.created_at
      FROM unnest(${conversationIds}::uuid[]) AS c(id)
      JOIN conversation_members AS cm
        ON cm.conversation_id = c.id AND cm.user_id = ${viewerId}::uuid
      CROSS JOIN LATERAL (
        SELECT * FROM messages AS msg
        WHERE msg.conversation_id = c.id
          AND msg.thread_root_id IS NULL
          AND (msg.expires_at IS NULL OR msg.expires_at > now())
          AND msg.seq > cm.cleared_seq
          AND NOT EXISTS (
            SELECT 1 FROM message_hides AS h
            WHERE h.user_id = ${viewerId}::uuid AND h.message_id = msg.id
          )
        ORDER BY msg.seq DESC
        LIMIT 1
      ) AS m`;
    return rows.map((row) => {
      const deleted = row.deleted_at !== null;
      return {
        conversationId: row.conversation_id,
        id: row.id,
        seq: row.seq,
        senderId: row.sender_id,
        type: row.type,
        content: deleted || row.content === null ? null : truncate(row.content),
        systemEvent: row.system_event,
        deleted,
        createdAt: row.created_at,
      };
    });
  }
}

function toConversationDto(
  conversation: ConversationRow,
  membership: ViewerMembership,
  peer: PublicUserDto | null,
  lastMessage: MessagePreviewDto | null,
  memberCount: number,
): ConversationDto {
  const now = Date.now();
  let preview: MessagePreviewDto | null = null;
  if (lastMessage !== null) {
    preview = {
      id: lastMessage.id,
      seq: lastMessage.seq,
      senderId: lastMessage.senderId,
      type: lastMessage.type,
      content: lastMessage.content,
      systemEvent: lastMessage.systemEvent,
      deleted: lastMessage.deleted,
      createdAt: lastMessage.createdAt,
    };
  }
  return {
    id: conversation.id,
    type: conversation.type,
    title: conversation.title,
    description: conversation.description,
    avatarUrl: conversationAvatarUrl(conversation.avatarKey),
    peer,
    memberCount,
    myRole: membership.role,
    lastSeq: conversation.lastSeq,
    lastReadSeq: membership.lastReadSeq,
    // Cleared messages are gone for the viewer: they are not unread either.
    unreadCount: Math.max(
      0,
      conversation.lastSeq - Math.max(membership.lastReadSeq, membership.clearedSeq),
    ),
    clearedSeq: membership.clearedSeq,
    draft: membership.draft,
    draftUpdatedAt: membership.draftUpdatedAt,
    mutedUntil:
      membership.mutedUntil !== null && membership.mutedUntil.getTime() > now
        ? membership.mutedUntil
        : null,
    folder: membership.folder === 'WORK' ? 'WORK' : null,
    messageTtlSeconds: conversation.messageTtlSeconds,
    lastMessage: preview,
    lastActivityAt: conversation.lastActivityAt,
    createdAt: conversation.createdAt,
  };
}

function toMemberDto(member: MemberRow, visibility: ReceiptVisibility): MemberDto {
  const id = member.user.id;
  return {
    user: toPublicUserDto(member.user, { hideLastSeen: visibility.blocked.has(id) }),
    role: member.role,
    joinedAt: member.joinedAt,
    lastReadSeq: visibility.readHidden.has(id) ? null : member.lastReadSeq,
    lastDeliveredSeq: member.lastDeliveredSeq,
  };
}

function emptyToNull(value: string | undefined): string | null {
  return value === undefined || value === '' ? null : value;
}

function groupFull(): AppException {
  return new AppException(
    HttpStatus.CONFLICT,
    ErrorCode.GROUP_FULL,
    `Groups can have at most ${String(MAX_GROUP_MEMBERS)} members`,
  );
}

function memberNotFound(): AppException {
  return new AppException(HttpStatus.NOT_FOUND, ErrorCode.MEMBER_NOT_FOUND, 'Member not found');
}

function ownershipTransferRequired(): AppException {
  return new AppException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    ErrorCode.OWNERSHIP_TRANSFER_REQUIRED,
    'The owner role changes only through an ownership transfer',
  );
}
