import type { NotificationType, PushPlatform } from '../generated/prisma/client';

/** What a device is told: the kind of event and where. Never content. */
export interface PushMessage {
  type: NotificationType;
  conversationId: string | null;
  messageId: string | null;
}

export interface PushTarget {
  token: string;
  platform: PushPlatform;
}

/**
 * Result of one delivery attempt:
 * - `delivered`: accepted by the provider;
 * - `invalid-token`: the token will never work again (app uninstalled, token rotated, other
 *   project); the device registration is deleted;
 * - `retry`: temporary (rate limited, provider unavailable, network); retried with backoff;
 * - `failed`: permanent for this message (a bug or a misconfiguration); logged, not retried.
 */
export type PushOutcome = 'delivered' | 'invalid-token' | 'retry' | 'failed';

/** A push provider. Implementations never throw: every problem maps to an outcome. */
export abstract class PushTransport {
  abstract readonly name: string;
  abstract send(target: PushTarget, message: PushMessage): Promise<PushOutcome>;
}

/** Generic, content-free text for platforms that need a visible alert (iOS). */
export const PUSH_TITLES: Record<NotificationType, string> = {
  NEW_MESSAGE: 'New message',
  MENTION: 'You were mentioned',
  GROUP_INVITATION: 'You were added to a group',
  MESSAGE_REACTION: 'New reaction',
};
