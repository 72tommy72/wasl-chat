import { byUser, MINUTE, type RateLimitPolicy } from '../common/rate-limit/rate-limit.decorator';

/**
 * Per-user limits on message operations, over HTTP and WebSocket alike. Both transports use the
 * same rule names, so they share one budget per user: switching transport does not double the
 * limit. Every rule here fans out to other users (events, notifications), which is why even
 * cheap operations are bounded.
 */

/** Sending and forwarding. Bursts of a few messages are normal; a sustained flood is not. */
export const MESSAGE_SEND_LIMITS: RateLimitPolicy[] = [
  { name: 'messages:send:user:burst', limit: 30, windowSeconds: 10, key: byUser },
  { name: 'messages:send:user', limit: 300, windowSeconds: 5 * MINUTE, key: byUser },
];

/** Edits and deletions (each one is broadcast to every member). */
export const MESSAGE_CHANGE_LIMITS: RateLimitPolicy[] = [
  { name: 'messages:change:user', limit: 60, windowSeconds: MINUTE, key: byUser },
];

/** Adding and removing reactions share one budget. */
export const REACTION_LIMITS: RateLimitPolicy[] = [
  { name: 'reactions:user', limit: 120, windowSeconds: MINUTE, key: byUser },
];

/** Pinning and unpinning share one budget. */
export const PIN_LIMITS: RateLimitPolicy[] = [
  { name: 'pins:user', limit: 30, windowSeconds: MINUTE, key: byUser },
];

/**
 * Read and delivery receipts. Clients send one per conversation as messages arrive or are
 * viewed, so the budget is generous; it only stops scripted floods.
 */
export const RECEIPT_LIMITS: RateLimitPolicy[] = [
  { name: 'receipts:user', limit: 300, windowSeconds: MINUTE, key: byUser },
];
