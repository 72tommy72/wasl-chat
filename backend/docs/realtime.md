# Realtime (Socket.IO)

The WebSocket API carries live events. Persistence and history stay in PostgreSQL and the REST
API. Anything a socket misses is recovered over HTTP (see "Delivery guarantees").

## Connecting

```ts
import { io } from 'socket.io-client';

const socket = io('https://api.example.com', {
  path: '/socket.io',
  transports: ['websocket'], // long-polling also works, but needs sticky sessions behind a load balancer
  auth: { token: accessToken },
});

socket.on('connect_error', (err) => {
  // err.data.code: AUTH_REQUIRED | INVALID_ACCESS_TOKEN | ACCESS_TOKEN_EXPIRED | SESSION_REVOKED | TOO_MANY_REQUESTS
});
```

- **Authentication** happens in the handshake, with the same rules as HTTP: a valid access token
  whose session is still active. The token is read from `auth.token`, or from an
  `Authorization: Bearer` header for non-browser clients.
- Tokens in the query string are refused, because URLs end up in proxy and access logs.
- **Origins:** browser origins must be in `CORS_ORIGINS`. This is checked for every transport,
  including plain WebSocket upgrades, which CORS does not cover.
- **Lifetime:** a socket lives as long as the access token that opened it. When the token expires,
  the server emits `auth.expired` and disconnects. The client refreshes its tokens and reconnects.
- **Sessions:** logging out, "sign out other devices", password changes and suspensions emit
  `session.revoked` (`{ reason }`) to exactly the affected devices and disconnect them. The
  session is also re-checked before every client event (Redis-cached, 30 s).
- **Limits:**
  - messages are at most 100 KB;
  - 30 new connections per minute per user, and at most 30 open sockets per user across all
    instances (counted from presence; the next one is refused with `TOO_MANY_REQUESTS`);
  - 120 events per 10 seconds per socket (in memory, checked first), and 300 events per
    10 seconds per user across all sockets (Redis);
  - sending, editing/deleting and receipts share their per-user budgets with the REST API
    (same rule names, see `src/messages/message.limits.ts`).

## Client events

Every client event is acknowledged with the same shape. The error codes are the HTTP API's codes
(see ADR-0003).

```ts
const ack = await socket.timeout(5000).emitWithAck('message.send', payload);
// { ok: true, data: … } | { ok: false, error: { code, message, details? } }
```

| Event                         | Payload                                                                     | `data` on success                                                |
| ----------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `message.send`                | `{ conversationId, clientMessageId, content?, replyToId?, attachmentIds? }` | `{ message, created }`                                           |
| `message.edit`                | `{ conversationId, messageId, content }`                                    | `{ message }`                                                    |
| `message.delete`              | `{ conversationId, messageId }`                                             | `{}`                                                             |
| `conversation.mark-read`      | `{ conversationId, seq }`                                                   | `{ conversationId, lastReadSeq, lastDeliveredSeq, unreadCount }` |
| `conversation.mark-delivered` | `{ conversationId, seq }`                                                   | same                                                             |
| `presence.subscribe`          | `{ userIds }` (1–200)                                                       | `{ statuses: [{ userId, online, lastSeenAt }] }`                 |
| `presence.unsubscribe`        | `{ userIds }`                                                               | `{}`                                                             |
| `typing.start`                | `{ conversationId }`                                                        | `{}`                                                             |
| `typing.stop`                 | `{ conversationId }`                                                        | `{}`                                                             |

The handlers call the same services as REST, so validation, authorization, idempotency
(`clientMessageId`) and rate limits are identical on both transports. The message is persisted
before the acknowledgement is sent. If no ack arrives (timeout, disconnect), the client retries
with the same `clientMessageId`, which cannot create a duplicate.

## Server events

| Event                                 | Payload                                        | Recipients                          |
| ------------------------------------- | ---------------------------------------------- | ----------------------------------- |
| `message.created`                     | `{ message }`                                  | all members (all their devices)     |
| `message.updated`                     | `{ message }`                                  | all members                         |
| `message.deleted`                     | `{ conversationId, messageId, seq }`           | all members                         |
| `reaction.added` / `reaction.removed` | `{ conversationId, messageId, userId, emoji }` | all members                         |
| `message.pinned` / `message.unpinned` | `{ conversationId, messageId, actorId }`       | all members                         |
| `conversation.created`                | `{ conversationId }`                           | the members                         |
| `conversation.updated`                | `{ conversationId, changes }`                  | the members                         |
| `conversation.members-added`          | `{ conversationId, userIds }`                  | the members, including the new ones |
| `conversation.member-removed`         | `{ conversationId, userId, reason }`           | the members and the removed user    |
| `conversation.member-role-changed`    | `{ conversationId, userId, role }`             | the members                         |
| `presence.updated`                    | `{ userId, online, lastSeenAt }`               | subscribers of that user            |
| `typing`                              | `{ conversationId, userId, typing }`           | the other members                   |
| `receipt.read`                        | `{ conversationId, userId, seq, readAt }`      | the other members                   |
| `receipt.delivered`                   | `{ conversationId, userId, seq }`              | the other members                   |
| `conversation.read-state`             | `{ conversationId, lastReadSeq }`              | my other devices                    |
| `conversation.mute-changed`           | `{ conversationId, mutedUntil }`               | my other devices                    |
| `message.hidden`                      | `{ conversationId, messageId }`                | my other devices ("delete for me")  |
| `conversation.cleared`                | `{ conversationId, clearedSeq }`               | my other devices ("clear chat")     |
| `conversation.draft`                  | `{ conversationId, draft, draftUpdatedAt }`    | my other devices                    |
| `notification.created`                | `{ notification }`                             | the recipient's devices             |
| `notifications.read`                  | `{ notificationIds }`                          | my other devices                    |
| `sessions.changed`                    | `{ reason }`                                   | my devices (sign-in, sign-out)      |
| `session.revoked`                     | `{ reason }`                                   | the devices of the ended sessions   |
| `auth.expired`                        | `{}`                                           | the socket whose token expired      |

- `message.*` events carry the same `MessageDto` as the REST API. The sender's own devices also
  get `clientMessageId`, so they can replace their optimistic placeholder.
- Conversation events are invalidations: the client refetches `GET /conversations/:id`, which is
  per-viewer (unread count, role, …).
- "My other devices" events skip the device that made the change (it has the result already).
- A message someone hid or cleared for themselves stays gone on their devices: later
  `message.updated` and reaction events for it are not sent to them.

## Delivery guarantees

- **Order of operations:** validate → authorize → persist → publish → acknowledge. Pushes are
  triggered by domain events published after the transaction commits. A pushed message therefore
  always exists in the database, and a rolled-back send is never pushed.
- **At most once per socket.** A device that was offline or disconnected misses pushes. It catches
  up with `GET /conversations/:id/messages?after=<last seq it has>`.
- `seq` is gap-free per conversation, so a client that receives `seq` N+2 after N knows it missed
  one and fetches it.
- **Fan-out** targets user rooms (`user:<id>`), one per user with every device joined. Session
  rooms (`session:<id>`) target a single device. With `SOCKET_IO_REDIS_ADAPTER=true`, rooms span
  all API instances (docs/redis.md); the worker publishes through the Socket.IO Redis emitter.

## Presence

- **Storage:** Redis, shared by all instances. Each socket is an entry in
  `presence:sockets:<userId>` (a sorted set scored by expiry). The instance holding the socket
  refreshes it every 25 s, and an entry counts as live for 60 s.
- **Transitions are atomic** (Lua). "Online" is published when the first socket arrives and
  "offline" when the last one leaves, so several devices produce exactly one event.
  `users.last_seen_at` is written when a user goes offline.
- **Crashed instances** stop refreshing their sockets. Every 30 s one instance (Redis lock) sweeps
  users whose entries all expired and publishes their "offline".
- **Visibility:** `presence.subscribe` returns, and subscribes to, only users who share a
  conversation with the caller and have no block with them in either direction. Others are left
  out silently. A block removes existing subscriptions in both directions at once, and so does
  leaving (or being removed from) the last conversation two users shared: from then on neither
  sees the other's presence (tested).
- **Redis down:** presence degrades (everyone appears offline). Messaging is unaffected.

## Typing

- Clients send `typing.start` every ~3 s while the user types and `typing.stop` when they stop.
- The server broadcasts at most one `typing: true` per user and conversation per 3 s, whatever
  the client sends (throttle key, `SET NX PX`).
- `typing: false` is broadcast only after a broadcast `typing: true` (active key, 6 s). Repeated
  stops, or start/stop pairs inside the window, broadcast nothing: at most two broadcasts per
  user, conversation and 3 s. A start right after a stop waits for the window (≤ 3 s).
- Recipients drop an indicator that is not refreshed within ~5 s, and when a message from that
  user arrives.
- Only members can send typing events. Direct conversations with a block refuse them
  (`USER_BLOCKED`). In groups, members with a block relation to the typist do not receive them.

## Receipts

Read and delivery state are per-member high-water marks: "everything up to `seq`". They are not
per-message rows.

- **Marking:** `conversation.mark-delivered` when a device receives messages, and
  `conversation.mark-read` when the user sees them. The REST equivalents are
  `POST /conversations/:id/delivered` and `POST /conversations/:id/read`, with body `{ seq }`.
- **One conditional `UPDATE`:**
  - it moves forwards only, so duplicate, late and out-of-order receipts from several devices are
    no-ops (tested with 10 concurrent receipts in random order);
  - it is capped at the conversation's latest `seq`;
  - read implies delivered.
- Only an advancing receipt publishes `receipt.read` / `receipt.delivered` to the other members,
  and `conversation.read-state` to the reader's other devices. The device that sent it gets the
  result in its ack.
- `unreadCount` = `last_seq - last_read_seq`. It is O(1) and needs no counting query.
- `GET /conversations/:id/messages/:messageId/receipts` lists who has read, received, or not yet
  received a message (the sender excluded), derived from the marks.

### Read receipts privacy

`PATCH /api/v1/users/me` with `{ readReceipts: false }` turns read receipts off (default on;
returned on `GET /users/me`). The rule is the usual one of messaging apps, and symmetric:

- **Direct conversations:** if either person turned them off, neither sees when the other read.
  Their `lastReadSeq` is `null` in the member list, `receipt.read` is not sent to them, and the
  message receipts list shows them as "delivered" at most. Delivery ticks are still shared.
- **Groups:** read receipts are always shared (the setting does not apply).
- **Blocks** hide everything in both directions, in any conversation: no read or delivery
  receipts, and the blocked person is left out of receipt lists.
- Turning them off does not stop your own read position from syncing between your devices
  (`conversation.read-state`) or from driving your unread counts.
