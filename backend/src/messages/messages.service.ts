import { HttpStatus, Injectable, type OnModuleInit } from '@nestjs/common';

import { AttachmentsService } from '../attachments/attachments.service';
import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  isRecord,
  toPage,
  type Page,
} from '../common/pagination/cursor';
import {
  ConversationAccessService,
  hasRole,
  outranks,
  type MembershipContext,
} from '../conversations/conversation-access.service';
import { PostingPolicy } from '../conversations/posting-policy.service';
import type { AttachmentKind, MessageType, Prisma } from '../generated/prisma/client';
import { uniqueViolation } from '../infrastructure/prisma/prisma-errors';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { JobHandlers } from '../jobs/job-workers.service';
import { MediaUrlSigner } from '../media/media-url.signer';
import { TimelineService } from '../timeline/timeline.service';
import { MESSAGE_EDIT_WINDOW_MS, type MessageDto } from './dto/message.dto';
import { MESSAGE_SELECT, notExpired, shownTo, toMessageDto } from './message.mapper';

export interface SendMessageInput {
  clientMessageId: string;
  content?: string | null | undefined;
  replyToId?: string | null | undefined;
  attachmentIds?: string[] | undefined;
  threadRootId?: string | null | undefined;
  /** For thread replies: show the reply in the main conversation as well. */
  alsoInChannel?: boolean | undefined;
  /** Set by forwarding, never by clients directly. */
  forwardedFromId?: string | null;
}

export interface SendResult {
  message: MessageDto;
  /** False when the request was a retry of an earlier send (same clientMessageId). */
  created: boolean;
}

export interface ListMessagesOptions {
  cursor?: string | undefined;
  after?: number | undefined;
  limit?: number | undefined;
}

/** `s`: last seq returned; `d`: direction, backwards (b, newest first) or forwards (f). */
interface MessageCursor {
  s: number;
  d: 'b' | 'f';
}

/** `seq` is a PostgreSQL integer. */
export const MAX_SEQ = 2_147_483_647;

const isMessageCursor = (value: unknown): value is MessageCursor =>
  isRecord(value) &&
  typeof value.s === 'number' &&
  Number.isInteger(value.s) &&
  value.s >= 0 &&
  value.s <= MAX_SEQ &&
  (value.d === 'b' || value.d === 'f');

const CLIENT_MESSAGE_ID_INDEX = 'messages_sender_id_client_message_id_key';
const PURGE_BATCH = 500;

/**
 * Sending, reading, editing, deleting and forwarding messages. Shared by the REST API and the
 * WebSocket gateway, so both transports get the same validation, authorization and idempotency.
 *
 * Send pipeline: validate → authorize (membership, blocks) → persist (one transaction: sequence
 * number, message, attachments) → publish `message.created` after commit → return. Realtime
 * delivery hangs off the event; it never replaces persistence.
 */
@Injectable()
export class MessagesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly posting: PostingPolicy,
    private readonly timeline: TimelineService,
    private readonly events: DomainEvents,
    private readonly signer: MediaUrlSigner,
    private readonly attachments: AttachmentsService,
    private readonly handlers: JobHandlers,
  ) {}

  onModuleInit(): void {
    this.handlers.register('maintenance', 'purge-expired-messages', async () => {
      while ((await this.purgeExpired()) === PURGE_BATCH);
    });
  }

  // ─── Send ──────────────────────────────────────────────────────────────────────────────

  async send(userId: string, conversationId: string, input: SendMessageInput): Promise<SendResult> {
    const content = normaliseContent(input.content);
    const attachmentIds = [...new Set(input.attachmentIds ?? [])];
    const replyToId = input.replyToId ?? null;
    const forwardedFromId = input.forwardedFromId ?? null;
    const threadRootId = input.threadRootId ?? null;
    if (content === null && attachmentIds.length === 0) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.EMPTY_MESSAGE,
        'A message needs content or at least one attachment',
      );
    }

    const membership = await this.access.requireMember(conversationId, userId);
    const fingerprint = {
      conversationId,
      content,
      replyToId,
      forwardedFromId,
      threadRootId,
      attachmentIds,
    };
    const replay = await this.findReplay(userId, input.clientMessageId, fingerprint);
    if (replay !== null) return { message: replay, created: false };

    await this.posting.assertCanPost(userId, membership);
    if (replyToId !== null) await this.assertReplyTarget(conversationId, replyToId);
    if (threadRootId !== null) await this.assertThreadRoot(conversationId, threadRootId);

    let messageId: string;
    let seq: number;
    let mentionedUserIds: string[];
    try {
      ({
        id: messageId,
        seq,
        mentionedUserIds,
      } = await this.prisma.$transaction(async (tx) => {
        const type = await this.typeFromAttachments(tx, userId, conversationId, attachmentIds);
        const message = await this.timeline.append(tx, {
          conversationId,
          senderId: userId,
          type,
          content,
          clientMessageId: input.clientMessageId,
          replyToId,
          forwardedFromId,
          threadRootId,
          alsoInChannel: input.alsoInChannel === true,
          requireSenderMembership: true,
        });
        if (attachmentIds.length > 0) {
          // Conditional on "still unused": two sends racing for one attachment cannot both win.
          const linked = await tx.attachment.updateMany({
            where: { id: { in: attachmentIds }, ...usableAttachment(userId, conversationId) },
            data: { messageId: message.id },
          });
          if (linked.count !== attachmentIds.length) throw attachmentNotUsable();
        }
        const mentioned = await this.resolveMentions(tx, conversationId, userId, content);
        if (mentioned.length > 0) {
          await tx.messageMention.createMany({
            data: mentioned.map((mentionedId) => ({ messageId: message.id, userId: mentionedId })),
          });
        }
        return { ...message, mentionedUserIds: mentioned };
      }));
    } catch (error: unknown) {
      // A concurrent retry with the same key committed first: answer like any retry.
      if (uniqueViolation(error) === CLIENT_MESSAGE_ID_INDEX) {
        const raced = await this.findReplay(userId, input.clientMessageId, fingerprint);
        if (raced !== null) return { message: raced, created: false };
      }
      throw error;
    }

    this.events.publish('message.created', {
      conversationId,
      messageId,
      seq,
      senderId: userId,
      mentionedUserIds,
      threadRootId,
    });
    return { message: await this.getById(userId, messageId), created: true };
  }

  /**
   * Copies a message into another conversation of the caller: content and attachments (the files
   * are copied, so deleting either message never affects the other).
   */
  async forward(
    userId: string,
    sourceConversationId: string,
    messageId: string,
    target: { conversationId: string; clientMessageId: string },
  ): Promise<SendResult> {
    const sourceMembership = await this.access.requireMember(sourceConversationId, userId);
    const source = await this.prisma.message.findFirst({
      where: {
        id: messageId,
        conversationId: sourceConversationId,
        deletedAt: null,
        AND: [notExpired(new Date()), shownTo(userId, sourceMembership.clearedSeq)],
      },
      select: { id: true, type: true, content: true },
    });
    if (source === null) throw messageNotFound();
    if (source.type === 'SYSTEM') {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.MESSAGE_NOT_FORWARDABLE,
        'System messages cannot be forwarded',
      );
    }
    // Validate the target before copying any file; a retry returns the earlier forward as is.
    const membership = await this.access.requireMember(target.conversationId, userId);
    const earlier = await this.prisma.message.findUnique({
      where: {
        senderId_clientMessageId: { senderId: userId, clientMessageId: target.clientMessageId },
      },
      select: { id: true, conversationId: true, forwardedFromId: true },
    });
    if (earlier !== null) {
      if (
        earlier.conversationId !== target.conversationId ||
        earlier.forwardedFromId !== source.id
      ) {
        throw idempotencyKeyReused();
      }
      return { message: await this.getById(userId, earlier.id), created: false };
    }
    await this.posting.assertCanPost(userId, membership);

    const attachmentIds = await this.attachments.copyForForward(
      userId,
      source.id,
      target.conversationId,
    );
    return this.send(userId, target.conversationId, {
      clientMessageId: target.clientMessageId,
      content: source.content,
      attachmentIds,
      forwardedFromId: source.id,
    });
  }

  // ─── Read ──────────────────────────────────────────────────────────────────────────────

  /**
   * The main timeline (thread replies are listed with their thread). Deleted messages stay as
   * tombstones so `seq` has no holes; expired disappearing messages are hidden.
   */
  async list(
    userId: string,
    conversationId: string,
    options: ListMessagesOptions = {},
  ): Promise<Page<MessageDto>> {
    if (options.cursor !== undefined && options.after !== undefined) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.VALIDATION_FAILED,
        'Use either cursor or after, not both',
        [{ field: 'after', rule: 'exclusive', message: 'Cannot be combined with cursor' }],
      );
    }
    const membership = await this.access.requireMember(conversationId, userId);
    const limit = options.limit ?? DEFAULT_PAGE_SIZE;
    const position: MessageCursor =
      options.cursor !== undefined
        ? decodeCursor(options.cursor, isMessageCursor)
        : options.after !== undefined
          ? { s: options.after, d: 'f' }
          : { s: MAX_SEQ, d: 'b' };
    const forwards = position.d === 'f';
    const now = new Date();

    const rows = await this.prisma.message.findMany({
      where: {
        conversationId,
        AND: [
          // Top-level messages, and thread replies that were also sent to the conversation.
          { OR: [{ threadRootId: null }, { alsoInChannel: true }] },
          { seq: forwards ? { gt: position.s } : { lt: position.s } },
          shownTo(userId, membership.clearedSeq),
          notExpired(now),
        ],
      },
      orderBy: { seq: forwards ? 'asc' : 'desc' },
      take: limit + 1,
      select: MESSAGE_SELECT,
    });
    return toPage(
      rows,
      limit,
      (row) => toMessageDto(userId, row, this.signer, now),
      (row) => ({ s: row.seq, d: position.d }),
    );
  }

  async get(userId: string, conversationId: string, messageId: string): Promise<MessageDto> {
    const membership = await this.access.requireMember(conversationId, userId);
    return this.getById(userId, messageId, conversationId, membership.clearedSeq);
  }

  /** Replies in the thread of a top-level message, oldest first. */
  async listThread(
    userId: string,
    conversationId: string,
    rootId: string,
    options: { cursor?: string | undefined; limit?: number | undefined } = {},
  ): Promise<Page<MessageDto>> {
    const membership = await this.access.requireMember(conversationId, userId);
    const root = await this.prisma.message.findFirst({
      where: {
        id: rootId,
        conversationId,
        threadRootId: null,
        AND: [notExpired(new Date()), shownTo(userId, membership.clearedSeq)],
      },
      select: { id: true },
    });
    if (root === null) throw messageNotFound();
    const limit = options.limit ?? DEFAULT_PAGE_SIZE;
    const after =
      options.cursor === undefined ? 0 : decodeCursor(options.cursor, isMessageCursor).s;
    const now = new Date();
    const rows = await this.prisma.message.findMany({
      where: {
        threadRootId: rootId,
        AND: [{ seq: { gt: after } }, notExpired(now), shownTo(userId, membership.clearedSeq)],
      },
      orderBy: { seq: 'asc' },
      take: limit + 1,
      select: MESSAGE_SELECT,
    });
    return toPage(
      rows,
      limit,
      (row) => toMessageDto(userId, row, this.signer, now),
      (row) => ({ s: row.seq, d: 'f' }),
    );
  }

  // ─── Delete for me ─────────────────────────────────────────────────────────────────────

  /**
   * "Delete for me": hides one message for the caller only (every device), and stays hidden
   * however the message changes later. Idempotent. Everyone else keeps seeing it.
   */
  async hide(
    userId: string,
    conversationId: string,
    messageId: string,
    sessionId: string | null = null,
  ): Promise<void> {
    const membership = await this.access.requireMember(conversationId, userId);
    // Already hidden is fine (idempotent); cleared or expired messages are gone.
    const message = await this.prisma.message.findFirst({
      where: {
        id: messageId,
        conversationId,
        seq: { gt: membership.clearedSeq },
        ...notExpired(new Date()),
      },
      select: { id: true },
    });
    if (message === null) throw messageNotFound();
    const { count } = await this.prisma.messageHide.createMany({
      data: [{ userId, messageId }],
      skipDuplicates: true,
    });
    if (count > 0) {
      this.events.publish('message.hidden', { userId, conversationId, messageId, sessionId });
    }
  }

  // ─── Edit and delete ───────────────────────────────────────────────────────────────────

  /** Authors only, within the edit window. Forwarded, deleted and SYSTEM messages are final. */
  async edit(
    userId: string,
    conversationId: string,
    messageId: string,
    content: string,
  ): Promise<MessageDto> {
    const membership = await this.access.requireMember(conversationId, userId);
    const message = await this.findVisible(conversationId, messageId);
    if (message.senderId !== userId) throw notAuthor();
    if (
      message.type === 'SYSTEM' ||
      message.deletedAt !== null ||
      message.forwardedFromId !== null
    ) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.MESSAGE_NOT_EDITABLE,
        'This message cannot be edited',
      );
    }
    if (Date.now() - message.createdAt.getTime() > MESSAGE_EDIT_WINDOW_MS) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.EDIT_WINDOW_EXPIRED,
        `Messages can be edited for ${String(MESSAGE_EDIT_WINDOW_MS / 60_000)} minutes`,
      );
    }
    await this.posting.assertCanPost(userId, membership);

    const trimmed = content.trim();
    if (trimmed !== message.content) {
      const added = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.message.updateMany({
          where: { id: messageId, deletedAt: null },
          data: { content: trimmed, editedAt: new Date() },
        });
        if (updated.count === 0) throw messageNotFound(); // Deleted concurrently.
        const mentioned = await this.resolveMentions(tx, conversationId, userId, trimmed);
        const before = await tx.messageMention.findMany({
          where: { messageId },
          select: { userId: true },
        });
        const previous = new Set(before.map((row) => row.userId));
        await tx.messageMention.deleteMany({
          where: { messageId, userId: { notIn: mentioned } },
        });
        const fresh = mentioned.filter((id) => !previous.has(id));
        if (fresh.length > 0) {
          await tx.messageMention.createMany({
            data: fresh.map((mentionedId) => ({ messageId, userId: mentionedId })),
          });
        }
        return fresh;
      });
      this.events.publish('message.updated', {
        conversationId,
        messageId,
        seq: message.seq,
        actorId: userId,
        mentionedUserIds: added,
      });
    }
    return this.getById(userId, messageId, conversationId);
  }

  /** Group moderation: an admin cannot delete another admin's (or the owner's) messages. */
  private async outranksSender(
    membership: MembershipContext,
    message: { senderId: string },
  ): Promise<boolean> {
    if (membership.type !== 'GROUP' || !hasRole(membership.role, 'ADMIN')) return false;
    const sender = await this.prisma.conversationMember.findUnique({
      where: {
        conversationId_userId: {
          conversationId: membership.conversationId,
          userId: message.senderId,
        },
      },
      select: { role: true },
    });
    return sender === null || outranks(membership.role, sender.role);
  }

  /**
   * Soft delete ("deleted for everyone"): the row stays as a tombstone, its content, attachments,
   * reactions, mentions and pin are removed. Authors can delete their own messages. In groups,
   * moderators can delete messages of members ranked strictly below them (the owner: admins and
   * members; admins: members), and of people who have left. Idempotent.
   */
  async delete(userId: string, conversationId: string, messageId: string): Promise<void> {
    const membership = await this.access.requireMember(conversationId, userId);
    const message = await this.findVisible(conversationId, messageId);
    if (message.type === 'SYSTEM') {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.MESSAGE_NOT_EDITABLE,
        'System messages cannot be deleted',
      );
    }
    if (message.senderId !== userId && !(await this.outranksSender(membership, message))) {
      throw notAuthor();
    }
    if (message.deletedAt !== null) return;
    await this.tombstone(conversationId, messageId, message.seq, userId);
  }

  /**
   * Platform moderation (an admin acting on an abuse report): deletes any message for everyone,
   * whoever wrote it and wherever. Returns false if it was already gone.
   */
  async deleteAsModerator(adminId: string, messageId: string): Promise<boolean> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: { conversationId: true, seq: true, type: true, deletedAt: true },
    });
    if (message?.deletedAt !== null || message.type === 'SYSTEM') return false;
    return this.tombstone(message.conversationId, messageId, message.seq, adminId);
  }

  /** Clears a message to a tombstone and publishes the deletion. False if already deleted. */
  private async tombstone(
    conversationId: string,
    messageId: string,
    seq: number,
    actorId: string,
  ): Promise<boolean> {
    const orphaned = await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.message.updateMany({
        where: { id: messageId, deletedAt: null },
        data: { deletedAt: new Date(), content: null },
      });
      if (deleted.count === 0) return null; // Someone else deleted it a moment ago.
      await tx.messageReaction.deleteMany({ where: { messageId } });
      await tx.messageMention.deleteMany({ where: { messageId } });
      await tx.pinnedMessage.deleteMany({ where: { messageId } });
      const attachments = await tx.attachment.findMany({
        where: { messageId },
        select: { storageKey: true, thumbnailKey: true },
      });
      await tx.attachment.deleteMany({ where: { messageId } });
      return attachments.flatMap(({ storageKey, thumbnailKey }) =>
        thumbnailKey === null ? [storageKey] : [storageKey, thumbnailKey],
      );
    });
    if (orphaned === null) return false;

    this.events.publish('message.deleted', { conversationId, messageId, seq, actorId });
    if (orphaned.length > 0) this.events.publish('storage.orphaned', { keys: orphaned });
    return true;
  }

  /**
   * Disappearing messages: rows past their expiry are hidden at once (every read filters on
   * `expires_at`) and deleted here, a batch at a time, with their attachment files. Reactions,
   * mentions, pins and thread replies go with them (foreign keys cascade).
   */
  async purgeExpired(now = new Date()): Promise<number> {
    const expired = await this.prisma.message.findMany({
      where: { expiresAt: { lt: now } },
      orderBy: { expiresAt: 'asc' },
      take: PURGE_BATCH,
      select: { id: true },
    });
    if (expired.length === 0) return 0;
    const ids = expired.map(({ id }) => id);
    const files = await this.prisma.attachment.findMany({
      where: { messageId: { in: ids } },
      select: { storageKey: true, thumbnailKey: true },
    });
    await this.prisma.$transaction([
      this.prisma.attachment.deleteMany({ where: { messageId: { in: ids } } }),
      this.prisma.message.deleteMany({ where: { id: { in: ids } } }),
    ]);
    const keys = files.flatMap(({ storageKey, thumbnailKey }) =>
      thumbnailKey === null ? [storageKey] : [storageKey, thumbnailKey],
    );
    if (keys.length > 0) this.events.publish('storage.orphaned', { keys });
    return ids.length;
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────────────────

  private async getById(
    viewerId: string,
    messageId: string,
    conversationId?: string,
    clearedSeq = 0,
  ): Promise<MessageDto> {
    const now = new Date();
    const row = await this.prisma.message.findFirst({
      where: {
        id: messageId,
        ...(conversationId === undefined ? {} : { conversationId }),
        AND: [notExpired(now), shownTo(viewerId, clearedSeq)],
      },
      select: MESSAGE_SELECT,
    });
    if (row === null) throw messageNotFound();
    return toMessageDto(viewerId, row, this.signer, now);
  }

  private async findVisible(conversationId: string, messageId: string) {
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId, ...notExpired(new Date()) },
      select: {
        seq: true,
        senderId: true,
        type: true,
        content: true,
        forwardedFromId: true,
        deletedAt: true,
        createdAt: true,
      },
    });
    if (message === null) throw messageNotFound();
    return message;
  }

  /**
   * An earlier message sent with this idempotency key. Same request → the original message (the
   * client retried). Different request → 409, because silently returning a different message
   * than the client asked for would hide a client bug.
   */
  private async findReplay(
    userId: string,
    clientMessageId: string,
    expected: {
      conversationId: string;
      content: string | null;
      replyToId: string | null;
      forwardedFromId: string | null;
      threadRootId: string | null;
      attachmentIds: string[];
    },
  ): Promise<MessageDto | null> {
    const existing = await this.prisma.message.findUnique({
      where: { senderId_clientMessageId: { senderId: userId, clientMessageId } },
      select: {
        id: true,
        conversationId: true,
        content: true,
        replyToId: true,
        forwardedFromId: true,
        threadRootId: true,
        deletedAt: true,
        attachments: { select: { id: true } },
      },
    });
    if (existing === null) return null;

    const sameAttachments =
      existing.attachments.length === expected.attachmentIds.length &&
      existing.attachments.every(({ id }) => expected.attachmentIds.includes(id));
    const same =
      existing.conversationId === expected.conversationId &&
      // A deleted message lost its content: the key and conversation are all that can match.
      (existing.deletedAt !== null ||
        (existing.content === expected.content &&
          existing.replyToId === expected.replyToId &&
          existing.forwardedFromId === expected.forwardedFromId &&
          existing.threadRootId === expected.threadRootId &&
          sameAttachments));
    if (!same) throw idempotencyKeyReused();
    return this.getById(userId, existing.id);
  }

  private async assertReplyTarget(conversationId: string, replyToId: string): Promise<void> {
    const target = await this.prisma.message.findFirst({
      where: {
        id: replyToId,
        conversationId,
        deletedAt: null,
        type: { not: 'SYSTEM' },
        ...notExpired(new Date()),
      },
      select: { id: true },
    });
    if (target === null) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.INVALID_REPLY_TARGET,
        'The message you reply to does not exist in this conversation',
      );
    }
  }

  /** Threads are one level deep: the root is a visible top-level message of this conversation. */
  private async assertThreadRoot(conversationId: string, rootId: string): Promise<void> {
    const root = await this.prisma.message.findFirst({
      where: {
        id: rootId,
        conversationId,
        threadRootId: null,
        deletedAt: null,
        type: { not: 'SYSTEM' },
        ...notExpired(new Date()),
      },
      select: { id: true },
    });
    if (root === null) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.INVALID_THREAD_ROOT,
        'Threads start from a visible top-level message of this conversation',
      );
    }
  }

  /**
   * `@username` tokens that name current, active members (other than the author). Anything
   * else — unknown names, non-members, email addresses — is plain text.
   */
  private async resolveMentions(
    tx: Prisma.TransactionClient,
    conversationId: string,
    authorId: string,
    content: string | null,
  ): Promise<string[]> {
    const usernames = parseMentions(content);
    if (usernames.length === 0) return [];
    const members = await tx.conversationMember.findMany({
      where: {
        conversationId,
        userId: { not: authorId },
        user: { username: { in: usernames }, status: 'ACTIVE' },
      },
      select: { userId: true },
    });
    return members.map(({ userId }) => userId);
  }

  private async typeFromAttachments(
    tx: Prisma.TransactionClient,
    userId: string,
    conversationId: string,
    attachmentIds: string[],
  ): Promise<MessageType> {
    if (attachmentIds.length === 0) return 'TEXT';
    const attachments = await tx.attachment.findMany({
      where: { id: { in: attachmentIds }, ...usableAttachment(userId, conversationId) },
      select: { kind: true },
    });
    if (attachments.length !== attachmentIds.length) throw attachmentNotUsable();
    return messageTypeOf(attachments.map(({ kind }) => kind));
  }
}

/** Uploaded by the sender to this conversation, processed, and not attached to a message yet. */
function usableAttachment(userId: string, conversationId: string): Prisma.AttachmentWhereInput {
  return { uploaderId: userId, conversationId, messageId: null, status: 'READY' };
}

/**
 * The message type clients use for previews ("📷 Photo", "🎥 Video"): photos only → IMAGE;
 * photos and videos with at least one video → VIDEO; a single audio file → AUDIO (voice note);
 * anything else → FILE.
 */
export function messageTypeOf(kinds: AttachmentKind[]): MessageType {
  if (kinds.length === 0) return 'TEXT';
  if (kinds.every((kind) => kind === 'IMAGE')) return 'IMAGE';
  if (kinds.every((kind) => kind === 'IMAGE' || kind === 'VIDEO')) return 'VIDEO';
  if (kinds.length === 1 && kinds[0] === 'AUDIO') return 'AUDIO';
  return 'FILE';
}

const MENTION_PATTERN = /(?<![\p{L}\p{N}_@.])@([A-Za-z0-9_]{3,30})(?![A-Za-z0-9_])/gu;
const MAX_MENTIONS = 20;

/** Lower-cased, unique usernames mentioned in a text (at most 20). */
export function parseMentions(content: string | null): string[] {
  if (content === null) return [];
  const names = new Set<string>();
  for (const match of content.matchAll(MENTION_PATTERN)) {
    const name = match[1];
    if (name !== undefined) names.add(name.toLowerCase());
    if (names.size >= MAX_MENTIONS) break;
  }
  return [...names];
}

function normaliseContent(content: string | null | undefined): string | null {
  if (content === undefined || content === null) return null;
  const trimmed = content.trim();
  return trimmed === '' ? null : trimmed;
}

function idempotencyKeyReused(): AppException {
  return new AppException(
    HttpStatus.CONFLICT,
    ErrorCode.IDEMPOTENCY_KEY_REUSED,
    'This clientMessageId was already used for a different message',
  );
}

function messageNotFound(): AppException {
  return new AppException(HttpStatus.NOT_FOUND, ErrorCode.MESSAGE_NOT_FOUND, 'Message not found');
}

function notAuthor(): AppException {
  return new AppException(
    HttpStatus.FORBIDDEN,
    ErrorCode.NOT_MESSAGE_AUTHOR,
    'Only the author can do this',
  );
}

function attachmentNotUsable(): AppException {
  return new AppException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    ErrorCode.ATTACHMENT_NOT_USABLE,
    'Attachments must be uploaded by you to this conversation and not be used yet',
  );
}
