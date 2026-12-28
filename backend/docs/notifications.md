# Notifications

Unread counters (`unreadCount` per conversation, from read positions) already say "there are new
messages". Notifications cover what deserves attention beyond that.

| Trigger                | In-app (row + `notification.created`) | Push (offline only)           | Email (offline only)        |
| ---------------------- | ------------------------------------- | ----------------------------- | --------------------------- |
| new message            | — (unread counters cover it)          | yes, unless the chat is muted | —                           |
| @mention               | `MENTION`                             | yes, **even if muted**        | at most 1 per chat per hour |
| added to a group       | `GROUP_INVITATION`                    | yes                           | —                           |
| reaction to my message | `MESSAGE_REACTION`                    | —                             | —                           |

## Rules

- **Nobody is notified about their own actions.** Recipients are skipped if:
  - they have a block relation with the actor, in either direction;
  - their account is deactivated or suspended.
- **"Offline"** means no live socket on any device, according to the Redis presence registry.
  Users who are online see the event in realtime, so they get no push.
- **No message content leaves the system:** pushes carry ids only, and emails say who and where,
  not what. Clients fetch the content with their own permissions. A deleted message deletes its
  notifications (foreign key cascade).
- **Idempotent:**
  - every row has a `dedupe_key` (`mention:<messageId>:<userId>`,
    `reaction:<messageId>:<userId>:<emoji>`, `group-added:<eventId>:<userId>`), and inserts skip
    duplicates;
  - a retried job never creates a second row;
  - emails are sent only for rows the job itself created (tested by running a job twice).
- **Durable:** domain events (after commit) enqueue `notifications` jobs (5 attempts, exponential
  backoff), with deterministic job ids per message or reaction. If Redis is down, the job runs
  in-process.

## API

| Endpoint                                 | Purpose                                        |
| ---------------------------------------- | ---------------------------------------------- |
| `GET /api/v1/notifications?unread=true`  | My notifications, newest first (keyset cursor) |
| `GET /api/v1/notifications/unread-count` | Badge count                                    |
| `POST /api/v1/notifications/:id/read`    | Mark one as read (idempotent; 404 if not mine) |
| `POST /api/v1/notifications/read-all`    | Mark all as read                               |

Realtime: `notification.created` with `{ notification }` goes to every device of the recipient.

## Channels

- **In-app:** PostgreSQL rows, indexed by `(user_id, created_at DESC, id DESC)` and
  `(user_id, read_at)`.
- **Push:** Firebase Cloud Messaging (below). `PUSH_TRANSPORT=log` records pushes without sending
  them (development); `memory` is for tests.
- **Email:** the mention template through the durable email queue. It is throttled per user and
  conversation with Redis `SET NX EX 3600`. Without Redis, the email is skipped (the push still
  goes out), because an unthrottled channel could flood an inbox.

## Push notifications

One provider for every platform: **FCM HTTP v1** (Android directly, iOS through FCM's APNs
relay, browsers through FCM web push). Set `PUSH_TRANSPORT=fcm` and `FCM_SERVICE_ACCOUNT` to the
JSON key of a Firebase service account with the "Firebase Cloud Messaging API Admin" role (one
line, never logged). The app signs an OAuth JWT with the key (RS256) and caches the access token
until shortly before it expires.

### Devices

A push token belongs to a **session** (one signed-in device), never just to a user:

| Endpoint                                          | Purpose                                           |
| ------------------------------------------------- | ------------------------------------------------- |
| `PUT /api/v1/auth/sessions/current/push-token`    | `{ token, platform: ANDROID \| IOS \| WEB }`; 204 |
| `DELETE /api/v1/auth/sessions/current/push-token` | Stop pushes to this device (idempotent); 204      |

- Register after sign-in and whenever the FCM SDK reports a new token; registering again
  replaces the token. 60 registrations per user per hour.
- A token registered by another session **moves** to the caller (the device changed accounts):
  the previous account stops receiving pushes on it at once.
- Logout, session revocation, password change and refresh-token reuse end the session and delete
  its token (`session.revoked`; the foreign key also cascades). Expired sessions get no pushes.
- `GET /api/v1/auth/sessions` shows `pushEnabled` per session.

### Payloads: ids, never content

| Platform | FCM message                                                                                 |
| -------- | ------------------------------------------------------------------------------------------- |
| Android  | data-only, `priority: HIGH`, TTL 24 h                                                       |
| Web      | data-only, `Urgency: high`, TTL 24 h; the service worker builds the notification            |
| iOS      | generic alert (`"New message"`, `"You were mentioned"`…), `mutable-content: 1`, `thread-id` |

Data is `{ type, conversationId, messageId }` (strings). The app, or the iOS notification
service extension, fetches the message with its own token and shows the real text on the device.
Message text, names and attachments never reach Google or Apple.

### Delivery

- Each push is a durable `push/deliver` job (5 attempts, exponential backoff), with a job id per
  type, message and recipient, so a retried notifications job does not push twice.
- Every device of the recipient is tried. Outcomes (metric `chat_push_deliveries_total`):

  | FCM answer                                                                    | Outcome         | Effect                                |
  | ----------------------------------------------------------------------------- | --------------- | ------------------------------------- |
  | 200                                                                           | `delivered`     | —                                     |
  | `UNREGISTERED`, `SENDER_ID_MISMATCH`, `INVALID_ARGUMENT` about the token      | `invalid-token` | the device registration is deleted    |
  | `QUOTA_EXCEEDED`, `UNAVAILABLE`, `INTERNAL`, 429, 5xx, network error, timeout | `retry`         | retried with backoff                  |
  | `THIRD_PARTY_AUTH_ERROR`, other 4xx                                           | `failed`        | logged (`push_rejected`), not retried |
  | 401                                                                           | —               | new access token, one immediate retry |

- **A retry goes only to the devices whose attempt was temporary**: the job's data is narrowed
  to them, so the others never get a duplicate.
- With Redis down, pushes are delivered in-process at once, without retries.

### Not implemented

- Direct APNs (`.p8` keys) or Web Push with VAPID keys without Firebase: FCM covers both.
- Per-device notification preferences: muting is per conversation, for all devices.
- Badge counts in the push: the app reads `GET /api/v1/notifications/unread-count`.
