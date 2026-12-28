import type { DefaultEventsMap, Server, Socket } from 'socket.io';

import type { AuthUser, VerifiedAccessToken } from '../auth/auth.types';
import type { ErrorDetail } from '../common/errors/app.exception';

/** Events clients send. Every one of them is acknowledged with an {@link Ack}. */
export const ClientEvent = {
  MESSAGE_SEND: 'message.send',
  MESSAGE_EDIT: 'message.edit',
  MESSAGE_DELETE: 'message.delete',
  PRESENCE_SUBSCRIBE: 'presence.subscribe',
  PRESENCE_UNSUBSCRIBE: 'presence.unsubscribe',
  TYPING_START: 'typing.start',
  TYPING_STOP: 'typing.stop',
  MARK_READ: 'conversation.mark-read',
  MARK_DELIVERED: 'conversation.mark-delivered',
  CALL_INVITE: 'call.invite',
  CALL_SIGNAL: 'call.signal',
  CALL_RESPOND: 'call.respond',
} as const;

/** Events the server pushes. */
export const ServerEvent = {
  MESSAGE_CREATED: 'message.created',
  MESSAGE_UPDATED: 'message.updated',
  MESSAGE_DELETED: 'message.deleted',
  REACTION_ADDED: 'reaction.added',
  REACTION_REMOVED: 'reaction.removed',
  MESSAGE_PINNED: 'message.pinned',
  MESSAGE_UNPINNED: 'message.unpinned',
  CONVERSATION_CREATED: 'conversation.created',
  CONVERSATION_UPDATED: 'conversation.updated',
  CONVERSATION_MEMBERS_ADDED: 'conversation.members-added',
  CONVERSATION_MEMBER_REMOVED: 'conversation.member-removed',
  CONVERSATION_MEMBER_ROLE_CHANGED: 'conversation.member-role-changed',
  PRESENCE_UPDATED: 'presence.updated',
  NOTIFICATION_CREATED: 'notification.created',
  /** My devices: another device marked notifications as read. */
  NOTIFICATIONS_READ: 'notifications.read',
  /** My devices: the list of signed-in devices changed (sign-in, sign-out). */
  SESSIONS_CHANGED: 'sessions.changed',
  /** My devices: I muted or unmuted a conversation on another device. */
  CONVERSATION_MUTE_CHANGED: 'conversation.mute-changed',
  /** My devices: I hid a message ("delete for me") on another device. */
  MESSAGE_HIDDEN: 'message.hidden',
  /** My devices: I cleared a conversation's history on another device. */
  CONVERSATION_CLEARED: 'conversation.cleared',
  /** My devices: the unsent draft of a conversation changed on another device. */
  CONVERSATION_DRAFT: 'conversation.draft',
  TYPING: 'typing',
  /** Another member read up to `seq`. */
  RECEIPT_READ: 'receipt.read',
  /** Another member's device received up to `seq`. */
  RECEIPT_DELIVERED: 'receipt.delivered',
  /** My read position changed on another of my devices (keeps unread counts in sync). */
  READ_STATE: 'conversation.read-state',
  /** Someone is calling me (direct conversations). */
  CALL_INCOMING: 'call.incoming',
  /** WebRTC negotiation data from the other person of a call. */
  CALL_SIGNAL: 'call.signal',
  /** The other person (or another device of mine) changed the call: accepted, declined, ended… */
  CALL_STATE: 'call.state',
  /** Sent right before the server disconnects a socket whose session ended. */
  SESSION_REVOKED: 'session.revoked',
  /** Sent right before the server disconnects a socket whose access token expired. */
  AUTH_EXPIRED: 'auth.expired',
} as const;

export interface AckError {
  code: string;
  message: string;
  details?: readonly ErrorDetail[];
}

/** Acknowledgement of a client event: the same success/error shape for every event. */
export type Ack<T> = { ok: true; data: T } | { ok: false; error: AckError };

export interface SocketData {
  user: AuthUser;
  token: VerifiedAccessToken;
}

export type AppSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;
export type AppServer = Server<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;

/** Every socket of a user joins this room; fan-out targets users, not sockets. */
export const userRoom = (userId: string): string => `user:${userId}`;
/** Every socket of one session (device), so revoking a session can disconnect exactly those. */
export const sessionRoom = (sessionId: string): string => `session:${sessionId}`;
/** Sockets subscribed to a user's online status. */
export const presenceRoom = (userId: string): string => `presence:${userId}`;
