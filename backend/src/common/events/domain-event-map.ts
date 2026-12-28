import type { MemberRole, SessionRevokeReason, UserStatus } from '../../generated/prisma/client';

/**
 * Every domain event and its payload. Payloads carry ids and the minimum data subscribers need;
 * subscribers load anything else themselves. Published only after the change is committed.
 */
export interface DomainEventMap {
  // Accounts
  'session.created': { userId: string; sessionId: string };
  'session.revoked': { userId: string; sessionIds: string[]; reason: SessionRevokeReason };
  'user.status-changed': { userId: string; status: UserStatus };
  'user.profile-updated': { userId: string };
  'user.blocked': { blockerId: string; blockedId: string };
  'user.unblocked': { blockerId: string; blockedId: string };

  // Conversations
  'conversation.created': { conversationId: string; actorId: string; memberIds: string[] };
  'conversation.updated': { conversationId: string; actorId: string; changes: string[] };
  'conversation.members-added': { conversationId: string; actorId: string; userIds: string[] };
  'conversation.member-removed': {
    conversationId: string;
    actorId: string;
    userId: string;
    reason: 'removed' | 'left';
  };
  /** Per-user setting; `sessionId` is the device that changed it (it needs no echo). */
  'conversation.muted': {
    conversationId: string;
    userId: string;
    mutedUntil: Date | null;
    sessionId: string | null;
  };
  /** "Clear chat" on one device: the user's other devices drop messages up to `clearedSeq`. */
  'conversation.cleared': {
    conversationId: string;
    userId: string;
    clearedSeq: number;
    sessionId: string | null;
  };
  'conversation.draft-updated': {
    conversationId: string;
    userId: string;
    draft: string | null;
    draftUpdatedAt: Date;
    sessionId: string | null;
  };
  'conversation.member-role-changed': {
    conversationId: string;
    actorId: string;
    userId: string;
    role: MemberRole;
  };

  // Messages
  'message.created': {
    conversationId: string;
    messageId: string;
    seq: number;
    senderId: string;
    /** Users mentioned with @username (already filtered to members). */
    mentionedUserIds: string[];
    threadRootId: string | null;
  };
  'message.updated': {
    conversationId: string;
    messageId: string;
    seq: number;
    actorId: string;
    /** Members mentioned by this edit who were not mentioned before. */
    mentionedUserIds: string[];
  };
  'message.deleted': { conversationId: string; messageId: string; seq: number; actorId: string };
  /** "Delete for me": hidden for `userId` only. */
  'message.hidden': {
    conversationId: string;
    messageId: string;
    userId: string;
    sessionId: string | null;
  };
  'message.read': {
    conversationId: string;
    userId: string;
    seq: number;
    readAt: Date;
    /** The device that sent the receipt (its own sockets do not need the echo). */
    sessionId: string | null;
  };
  'message.delivered': { conversationId: string; userId: string; seq: number };
  'reaction.added': { conversationId: string; messageId: string; userId: string; emoji: string };
  'reaction.removed': { conversationId: string; messageId: string; userId: string; emoji: string };
  'message.pinned': { conversationId: string; messageId: string; actorId: string };
  'message.unpinned': { conversationId: string; messageId: string; actorId: string };

  // Storage
  /** Files no row references any more (deleted messages); the storage module removes them. */
  'storage.orphaned': { keys: string[] };

  // Notifications
  'notification.created': { userId: string; notificationId: string };
  /** `notificationIds: null` means "all of them". */
  'notifications.read': {
    userId: string;
    notificationIds: string[] | null;
    sessionId: string | null;
  };
}
