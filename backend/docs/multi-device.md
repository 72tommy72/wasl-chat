# Multi-device

A user can be signed in on several devices at once. Each device is a **session**, with its own
refresh token chain, its own sockets (room `session:<id>`), and a name, user agent and IP shown in
`GET /auth/sessions`.

## What stays in sync, and how

| State                       | Source of truth                      | Live sync to the user's other devices                        | Catch-up after being offline             |
| --------------------------- | ------------------------------------ | ------------------------------------------------------------ | ---------------------------------------- |
| Messages I send             | `messages`                           | `message.created`, including my `clientMessageId`            | `GET /sync/changes` (see `docs/sync.md`) |
| Edits, deletions, reactions | `messages`, `message_reactions`      | `message.updated`, `message.deleted`, `reaction.*`           | `GET /sync/changes`                      |
| Read position               | `conversation_members.last_read_seq` | `conversation.read-state` (not echoed to the sending device) | `GET /sync/state`                        |
| Notifications read          | `notifications.read_at`              | `notifications.read` with `{ notificationIds \| null }`      | `GET /notifications`                     |
| Mute                        | `conversation_members.muted_until`   | `conversation.mute-changed`                                  | `GET /sync/state`                        |
| Draft (unsent text)         | `conversation_members.draft`         | `conversation.draft`                                         | `GET /sync/state`, `drafts` in changes   |
| "Delete for me"             | `message_hides`                      | `message.hidden`                                             | `hidden` in `GET /sync/changes`          |
| "Clear chat"                | `conversation_members.cleared_seq`   | `conversation.cleared`                                       | `GET /sync/state`, `cleared` in changes  |
| Push token                  | `push_devices` (one per session)     | —                                                            | `pushEnabled` in `GET /auth/sessions`    |
| Signed-in devices           | `sessions`                           | `sessions.changed` on sign-in and sign-out                   | `GET /auth/sessions` (with `online`)     |
| Presence                    | Redis, per socket                    | online while any device has a socket                         | `presence.subscribe`                     |

- Changes made on one device are echoed to the others but not back to the device that made them;
  it has the result in its HTTP response or ack.
- The devices of one user never see each other's typing indicators.

## Session rules

- **At most 20 active sessions per user.** A new sign-in beyond that signs out the least recently
  used device (`revoked_reason = SESSION_LIMIT`). This bounds per-user state and limits how long a
  forgotten or stolen device stays useful. Two simultaneous sign-ins can briefly exceed the limit
  by one.
- **"Last active"** (`lastUsedAt`) is updated by token refreshes and when a socket connects, at
  most every 5 minutes per session.
- **Signing a device out** (`DELETE /auth/sessions/:id`, logout, logout-all, password change,
  suspension):
  - the device receives `session.revoked` and is disconnected immediately, on any instance;
  - its next HTTP request fails with `SESSION_REVOKED`;
  - the user's other devices receive `sessions.changed`.
- **Delivery receipts are per user, not per device.** `last_delivered_seq` means "delivered to at
  least one of the user's devices". Each device tracks what it has itself, by `seq`.

## Drafts

`PUT /api/v1/conversations/:id/draft` with `{ content }` (up to 4,000 characters; empty or
whitespace-only clears it; 204; 120 saves per minute per user) saves the unsent text of a
conversation for the user, so a message started on the phone can be finished on the laptop. Clients save it debounced (every few seconds while typing, and on leaving
the conversation), and clear it when the message is sent.

- The draft is private: only its author ever sees it (`draft`, `draftUpdatedAt` in the
  conversation list, `GET /sync/state`).
- The last save wins. The other devices get `conversation.draft` and replace their copy unless
  the user is editing it there right now.
- Sending a message does not clear the draft on the server (the client may have kept text
  for later); the client clears it explicitly.

## Not implemented

- Per-device notification settings (muting is per conversation, for all devices).
- Device-to-device message history transfer: a new device loads history from the server.
