import { MESSAGE_PREVIEW_LENGTH } from '../conversations/dto/conversation.dto';
import type { Prisma } from '../generated/prisma/client';
import type { MediaUrlSigner } from '../media/media-url.signer';
import type {
  AttachmentDto,
  MessageDto,
  ReactionSummaryDto,
  ReplyPreviewDto,
} from './dto/message.dto';

export const ATTACHMENT_SELECT = {
  id: true,
  kind: true,
  status: true,
  mimeType: true,
  fileName: true,
  sizeBytes: true,
  width: true,
  height: true,
  durationMs: true,
  thumbnailKey: true,
} as const satisfies Prisma.AttachmentSelect;

export const MESSAGE_SELECT = {
  id: true,
  conversationId: true,
  seq: true,
  senderId: true,
  type: true,
  content: true,
  systemEvent: true,
  clientMessageId: true,
  forwardedFromId: true,
  threadRootId: true,
  alsoInChannel: true,
  threadReplyCount: true,
  lastThreadReplyAt: true,
  editedAt: true,
  deletedAt: true,
  expiresAt: true,
  createdAt: true,
  replyTo: {
    select: {
      id: true,
      seq: true,
      senderId: true,
      type: true,
      content: true,
      deletedAt: true,
      expiresAt: true,
    },
  },
  attachments: { select: ATTACHMENT_SELECT, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  reactions: {
    select: { emoji: true, userId: true },
    orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
  },
  mentions: { select: { userId: true } },
  pin: { select: { pinnedAt: true } },
} as const satisfies Prisma.MessageSelect;

export type MessageRow = Prisma.MessageGetPayload<{ select: typeof MESSAGE_SELECT }>;
export type AttachmentRow = Prisma.AttachmentGetPayload<{ select: typeof ATTACHMENT_SELECT }>;

/** Messages that have not disappeared yet (disappearing messages are hidden at once). */
export function notExpired(now: Date): Prisma.MessageWhereInput {
  return { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
}

/**
 * Messages the viewer has not removed for themselves: "delete for me" (a hide row) and
 * "clear chat" (everything up to the member's `cleared_seq`).
 */
export function shownTo(userId: string, clearedSeq = 0): Prisma.MessageWhereInput {
  return {
    hiddenBy: { none: { userId } },
    ...(clearedSeq > 0 ? { seq: { gt: clearedSeq } } : {}),
  };
}

/** Signs attachment download URLs (see MediaUrlSigner). */
export type UrlSigner = Pick<MediaUrlSigner, 'sign'>;

export function toMessageDto(
  viewerId: string,
  row: MessageRow,
  signer: UrlSigner,
  now = new Date(),
): MessageDto {
  return {
    id: row.id,
    conversationId: row.conversationId,
    seq: row.seq,
    senderId: row.senderId,
    type: row.type,
    content: row.deletedAt === null ? row.content : null,
    systemEvent: (row.systemEvent ?? null) as Record<string, unknown> | null,
    clientMessageId: row.senderId === viewerId ? row.clientMessageId : null,
    replyTo: row.replyTo === null ? null : toReplyPreview(row.replyTo, now),
    forwarded: row.forwardedFromId !== null,
    threadRootId: row.threadRootId,
    alsoInChannel: row.alsoInChannel,
    threadReplyCount: row.threadReplyCount,
    lastThreadReplyAt: row.lastThreadReplyAt,
    attachments:
      row.deletedAt === null
        ? row.attachments.map((attachment) => toAttachmentDto(attachment, signer, now))
        : [],
    reactions: row.deletedAt === null ? summariseReactions(row.reactions) : [],
    mentions: row.deletedAt === null ? row.mentions.map(({ userId }) => userId) : [],
    pinned: row.pin !== null,
    editedAt: row.editedAt,
    deleted: row.deletedAt !== null,
    deletedAt: row.deletedAt,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

function toReplyPreview(reply: NonNullable<MessageRow['replyTo']>, now: Date): ReplyPreviewDto {
  const unavailable =
    reply.deletedAt !== null || (reply.expiresAt !== null && reply.expiresAt <= now);
  return {
    id: reply.id,
    seq: reply.seq,
    senderId: reply.senderId,
    type: reply.type,
    content: unavailable || reply.content === null ? null : truncate(reply.content),
    unavailable,
  };
}

export const attachmentPath = (attachmentId: string, variant: 'content' | 'thumbnail'): string =>
  `/api/v1/attachments/${attachmentId}/${variant}`;

export function toAttachmentDto(
  attachment: AttachmentRow,
  signer: UrlSigner,
  now = new Date(),
): AttachmentDto {
  return {
    id: attachment.id,
    kind: attachment.kind,
    status: attachment.status,
    mimeType: attachment.mimeType,
    fileName: attachment.fileName,
    sizeBytes: attachment.sizeBytes,
    width: attachment.width,
    height: attachment.height,
    durationMs: attachment.durationMs,
    url: signer.sign(attachmentPath(attachment.id, 'content'), now.getTime()),
    thumbnailUrl:
      attachment.thumbnailKey === null
        ? null
        : signer.sign(attachmentPath(attachment.id, 'thumbnail'), now.getTime()),
  };
}

/** Cuts by code points, so emoji and other astral characters are never split in half. */
export function truncate(content: string, length = MESSAGE_PREVIEW_LENGTH): string {
  const chars = Array.from(content);
  return chars.length <= length ? content : `${chars.slice(0, length).join('')}…`;
}

/** One entry per emoji, in the order the emoji was first used. */
export function summariseReactions(
  reactions: readonly { emoji: string; userId: string }[],
): ReactionSummaryDto[] {
  const byEmoji = new Map<string, string[]>();
  for (const { emoji, userId } of reactions) {
    const users = byEmoji.get(emoji);
    if (users === undefined) byEmoji.set(emoji, [userId]);
    else users.push(userId);
  }
  return [...byEmoji].map(([emoji, userIds]) => ({ emoji, count: userIds.length, userIds }));
}
