/**
 * Redis layout of presence (docs/redis.md), shared with code outside the realtime module that
 * reads it (the session list shows which devices are online).
 */

/** Sorted set of a user's live sockets, scored by expiry (ms since epoch). */
export const socketsKey = (userId: string): string => `presence:sockets:${userId}`;

/** One entry per socket: the session (device) it belongs to, and the socket id. */
export const presenceMember = (sessionId: string, socketId: string): string =>
  `${sessionId}/${socketId}`;

/** The session of an entry (socket ids never contain "/"). */
export const sessionOfMember = (member: string): string => member.split('/', 1)[0] ?? member;
