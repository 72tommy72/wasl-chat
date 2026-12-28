import type { NotificationType } from '../generated/prisma/client';

/**
 * A push for one user, decided by the notifications rules (docs/notifications.md). Ids only:
 * the device fetches content over the authenticated API, so message text never passes through
 * a push provider.
 */
export interface PushNotification {
  userId: string;
  type: NotificationType;
  conversationId: string | null;
  messageId: string | null;
}

/**
 * Where notification rules hand over pushes. The implementation (PushService) delivers them to
 * every signed-in device of the user that registered a push token.
 */
export abstract class PushNotifier {
  abstract send(pushes: PushNotification[]): Promise<void>;
}
