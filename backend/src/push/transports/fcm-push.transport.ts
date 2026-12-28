import type { PinoLogger } from 'nestjs-pino';

import {
  PUSH_TITLES,
  PushTransport,
  type PushMessage,
  type PushOutcome,
  type PushTarget,
} from '../push.types';
import { GoogleAccessTokens, type GoogleServiceAccount } from './google-service-account';

const FCM_API = 'https://fcm.googleapis.com';
const REQUEST_TIMEOUT_MS = 10_000;
/** Pushes about an event older than a day are not worth showing. */
const TTL_SECONDS = 86_400;

interface FcmError {
  error?: {
    code?: number;
    status?: string;
    message?: string;
    details?: { '@type'?: string; errorCode?: string }[];
  };
}

/**
 * Firebase Cloud Messaging, HTTP v1 API. One provider for Android, iOS (FCM forwards to APNs)
 * and the web (FCM web push).
 *
 * Payloads carry ids only (docs/notifications.md):
 * - Android and web get a data-only, high-priority message; the app or service worker fetches
 *   the content with its own token and builds the notification itself.
 * - iOS needs a visible alert, so it gets a generic one ("New message") with `mutable-content`:
 *   the app's notification service extension fetches the message and replaces the text on the
 *   device. `thread-id` groups notifications per conversation.
 */
export class FcmPushTransport extends PushTransport {
  readonly name = 'fcm';
  private readonly tokens: GoogleAccessTokens;
  private readonly endpoint: string;

  constructor(
    account: GoogleServiceAccount,
    private readonly logger: PinoLogger,
    apiBaseUrl = FCM_API,
  ) {
    super();
    this.tokens = new GoogleAccessTokens(account, REQUEST_TIMEOUT_MS);
    this.endpoint = `${apiBaseUrl}/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`;
  }

  async send(target: PushTarget, message: PushMessage): Promise<PushOutcome> {
    const first = await this.attempt(target, message);
    if (first !== 'unauthenticated') return first;
    // The access token was revoked or expired early: one more try with a fresh one.
    this.tokens.invalidate();
    const second = await this.attempt(target, message);
    return second === 'unauthenticated' ? 'retry' : second;
  }

  private async attempt(
    target: PushTarget,
    message: PushMessage,
  ): Promise<PushOutcome | 'unauthenticated'> {
    let response: Response;
    try {
      const accessToken = await this.tokens.get();
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({ message: fcmMessage(target, message) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error: unknown) {
      this.logger.warn({ err: error, platform: target.platform }, 'FCM request failed');
      return 'retry';
    }
    if (response.ok) {
      await response.body?.cancel();
      return 'delivered';
    }
    const body = (await response.json().catch(() => ({}))) as FcmError;
    const outcome = classify(response.status, body);
    if (outcome === 'failed') {
      this.logger.error(
        {
          event: 'push_rejected',
          status: response.status,
          code: errorCode(body),
          platform: target.platform,
        },
        'FCM rejected a push',
      );
    }
    return outcome;
  }
}

/** The FCM `message` for one device. Data values must be strings. */
export function fcmMessage(target: PushTarget, message: PushMessage): Record<string, unknown> {
  const data: Record<string, string> = { type: message.type };
  if (message.conversationId !== null) data.conversationId = message.conversationId;
  if (message.messageId !== null) data.messageId = message.messageId;
  const base = { token: target.token, data };
  switch (target.platform) {
    case 'ANDROID':
      return { ...base, android: { priority: 'HIGH', ttl: `${TTL_SECONDS}s` } };
    case 'WEB':
      return { ...base, webpush: { headers: { Urgency: 'high', TTL: String(TTL_SECONDS) } } };
    case 'IOS':
      return {
        ...base,
        apns: {
          headers: {
            'apns-priority': '10',
            'apns-push-type': 'alert',
            'apns-expiration': String(Math.floor(Date.now() / 1000) + TTL_SECONDS),
          },
          payload: {
            aps: {
              alert: { title: PUSH_TITLES[message.type] },
              sound: 'default',
              'mutable-content': 1,
              ...(message.conversationId === null ? {} : { 'thread-id': message.conversationId }),
            },
          },
        },
      };
  }
}

function errorCode(body: FcmError): string | undefined {
  return (
    body.error?.details?.find((detail) => detail.errorCode !== undefined)?.errorCode ??
    body.error?.status
  );
}

/**
 * FCM v1 error codes (firebase.google.com/docs/reference/fcm/rest/v1/ErrorCode) to outcomes.
 * Only answers that are about the token itself delete the registration.
 */
function classify(status: number, body: FcmError): PushOutcome | 'unauthenticated' {
  const code = errorCode(body);
  switch (code) {
    case 'UNREGISTERED':
    case 'SENDER_ID_MISMATCH':
      return 'invalid-token';
    case 'INVALID_ARGUMENT':
      return /registration token/i.test(body.error?.message ?? '') ? 'invalid-token' : 'failed';
    case 'QUOTA_EXCEEDED':
    case 'UNAVAILABLE':
    case 'INTERNAL':
      return 'retry';
    case 'THIRD_PARTY_AUTH_ERROR':
      // APNs or web push credentials of the Firebase project are wrong: a configuration issue.
      return 'failed';
    default:
      break;
  }
  if (status === 401) return 'unauthenticated';
  if (status === 429 || status >= 500) return 'retry';
  return 'failed';
}
