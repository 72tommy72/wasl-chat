/** Mirrors the backend DTOs (backend/src/**\/dto). Dates travel as ISO strings. */
export type UserRole = 'USER' | 'ADMIN';
export type ConversationType = 'DIRECT' | 'GROUP';
export type MemberRole = 'OWNER' | 'ADMIN' | 'MEMBER';
export type MessageType = 'TEXT' | 'IMAGE' | 'FILE' | 'AUDIO' | 'VIDEO' | 'SYSTEM';
export type AttachmentKind = 'IMAGE' | 'FILE' | 'AUDIO' | 'VIDEO';
export type NotificationType = 'NEW_MESSAGE' | 'MENTION' | 'GROUP_INVITATION' | 'MESSAGE_REACTION';
export type ReportCategory =
  | 'SPAM' | 'HARASSMENT' | 'HATE' | 'SEXUAL' | 'VIOLENCE' | 'SCAM' | 'IMPERSONATION' | 'OTHER';
export type ReportStatus = 'OPEN' | 'RESOLVED' | 'DISMISSED';

export interface Me {
  id: string;
  email: string;
  username: string;
  displayName: string;
  bio: string | null;
  avatarUrl: string | null;
  emailVerified: boolean;
  role: UserRole;
  readReceipts: boolean;
  createdAt: string;
}
export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  bio: string | null;
  avatarUrl: string | null;
  lastSeenAt: string | null;
  active: boolean;
}
export interface BlockedUser extends PublicUser { blockedAt: string }
/** A story: a photo or a short text visible for 24 hours. */
export interface Story {
  id: string;
  userId: string;
  text: string | null;
  mediaUrl: string | null;
  width: number | null;
  height: number | null;
  createdAt: string;
  expiresAt: string;
  viewed: boolean;
  /** Only on my own stories. */
  viewCount: number | null;
}
/** One person's active stories, oldest first. */
export interface StoryGroup {
  user: PublicUser;
  stories: Story[];
  hasUnviewed: boolean;
  latestAt: string;
}
export interface StoryViewer { user: PublicUser; viewedAt: string }
export type AccountStatus = 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
/** An account as moderators see it. */
export interface AdminUser {
  id: string;
  email: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  role: UserRole;
  status: AccountStatus;
  emailVerified: boolean;
  lastSeenAt: string | null;
  createdAt: string;
}

export interface TokenPair {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
}
export interface Session {
  id: string;
  deviceName: string | null;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  current: boolean;
  pushEnabled: boolean;
  online: boolean | null;
}

export interface MessagePreview {
  id: string;
  seq: number;
  senderId: string;
  type: MessageType;
  content: string | null;
  systemEvent: SystemEvent | null;
  deleted: boolean;
  createdAt: string;
}
export interface Conversation {
  id: string;
  type: ConversationType;
  title: string | null;
  description: string | null;
  avatarUrl: string | null;
  peer: PublicUser | null;
  memberCount: number;
  myRole: MemberRole;
  lastSeq: number;
  lastReadSeq: number;
  unreadCount: number;
  clearedSeq: number;
  draft: string | null;
  draftUpdatedAt: string | null;
  mutedUntil: string | null;
  /** The chat is filed under this folder (private to me). */
  folder: 'WORK' | null;
  messageTtlSeconds: number | null;
  lastMessage: MessagePreview | null;
  lastActivityAt: string;
  createdAt: string;
}
export interface Member {
  user: PublicUser;
  role: MemberRole;
  joinedAt: string;
  lastReadSeq: number | null;
  lastDeliveredSeq: number;
}
export interface ConversationDetail extends Conversation { members: Member[] }

export interface SystemEvent {
  event: string;
  title?: string;
  userIds?: string[];
  userId?: string;
  role?: string;
  ttlSeconds?: number | null;
}
export interface Attachment {
  id: string;
  kind: AttachmentKind;
  status: 'PROCESSING' | 'READY' | 'FAILED';
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  url: string;
  thumbnailUrl: string | null;
}
/** One shared file in a conversation, with the message it came with. */
export interface SharedItem extends Attachment {
  messageId: string;
  messageSeq: number;
  senderId: string;
  sentAt: string;
}
export interface Reaction { emoji: string; count: number; userIds: string[] }
export interface ReplyPreview {
  id: string;
  seq: number;
  senderId: string;
  type: MessageType;
  content: string | null;
  unavailable: boolean;
}
export interface Message {
  id: string;
  conversationId: string;
  seq: number;
  senderId: string;
  type: MessageType;
  content: string | null;
  systemEvent: SystemEvent | null;
  clientMessageId: string | null;
  replyTo: ReplyPreview | null;
  forwarded: boolean;
  threadRootId: string | null;
  /** A thread reply that was also sent to the main conversation. */
  alsoInChannel: boolean;
  threadReplyCount: number;
  lastThreadReplyAt: string | null;
  attachments: Attachment[];
  reactions: Reaction[];
  mentions: string[];
  pinned: boolean;
  editedAt: string | null;
  deleted: boolean;
  deletedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}
/** A message as shown on screen: optimistic sends carry their delivery state. */
export interface ChatMessage extends Message {
  pending?: boolean;
  failed?: string;
}
export interface ScheduledMessage {
  id: string;
  conversationId: string;
  content: string;
  replyToId: string | null;
  scheduledFor: string;
  status: 'PENDING' | 'SENDING' | 'SENT' | 'CANCELLED' | 'FAILED';
  sentMessageId: string | null;
  failureReason: string | null;
  createdAt: string;
}
export interface MessageReceipts {
  read: { userId: string; lastReadAt: string | null }[];
  delivered: { userId: string; lastReadAt: string | null }[];
  pending: { userId: string; lastReadAt: string | null }[];
}
export interface AppNotification {
  id: string;
  type: NotificationType;
  actorId: string | null;
  conversationId: string | null;
  messageId: string | null;
  data: { title?: string; emoji?: string };
  read: boolean;
  createdAt: string;
}
export interface Report {
  id: string;
  category: ReportCategory;
  status: ReportStatus;
  details: string | null;
  reporter: PublicUser;
  targetUser: PublicUser | null;
  messageId: string | null;
  messageContent: string | null;
  messageDeleted: boolean | null;
  conversationId: string | null;
  conversationTitle: string | null;
  openReportsAgainstUser: number;
  resolution: string | null;
  resolvedById: string | null;
  resolvedAt: string | null;
  createdAt: string;
}
export interface Page<T> {
  data: T[];
  page: { nextCursor: string | null; hasMore: boolean };
}
