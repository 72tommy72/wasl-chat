# Database design

PostgreSQL is the source of truth for everything durable. Redis holds only ephemeral or
reconstructible state (presence, caches, rate-limit counters, queues). This document explains the
schema in `prisma/schema.prisma` and the migrations in `prisma/migrations/`.

## Entity relationships

```mermaid
erDiagram
  users ||--o{ sessions : "logs in on"
  sessions ||--o{ refresh_tokens : "rotates"
  users ||--o{ one_time_tokens : "verification / reset"
  users ||--o{ user_blocks : "blocks"
  users ||--o{ conversation_members : "belongs to"
  conversations ||--o{ conversation_members : has
  conversations ||--o{ messages : contains
  users ||--o{ messages : sends
  messages ||--o{ messages : "reply / forward / thread"
  messages ||--o{ message_reactions : has
  messages ||--o{ message_mentions : mentions
  messages ||--o| pinned_messages : "pinned as"
  conversations ||--o{ attachments : "uploaded to"
  messages ||--o{ attachments : carries
  users ||--o{ notifications : receives
  conversations ||--o{ scheduled_messages : "scheduled in"
  users ||--o{ reports : files
  sessions ||--o| push_devices : "push token of"
  users ||--o{ message_hides : "hides for self"
  messages ||--o{ message_hides : "hidden by"
```

| Table                  | Purpose                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `users`                | Accounts. Never hard-deleted: `status = DEACTIVATED` is the soft delete.              |
| `sessions`             | One row per logged-in device. Revoking it logs that device out of REST and WebSocket. |
| `refresh_tokens`       | SHA-256 of each refresh token; `used_at` marks rotated tokens (replay detection).     |
| `one_time_tokens`      | Hashed email-verification / password-reset tokens, single use, short TTL.             |
| `user_blocks`          | Directed block relationship (blocker → blocked).                                      |
| `conversations`        | DIRECT (two people) or GROUP. Holds the per-conversation message sequence counter.    |
| `conversation_members` | Active membership + role + read/delivered marks + mute + "clear chat" mark + draft.   |
| `messages`             | Timeline entries, ordered by `seq`. Soft-deleted (`deleted_at`), optionally expiring. |
| `message_reactions`    | (message, user, emoji) — a user can add several different emojis.                     |
| `message_mentions`     | Resolved `@username` mentions, for notifications and "mentions of me".                |
| `pinned_messages`      | At most one pin per message; listed per conversation.                                 |
| `attachments`          | Uploaded files, scoped to a conversation; linked to a message when sent.              |
| `notifications`        | In-app notifications, deduplicated by `dedupe_key`.                                   |
| `scheduled_messages`   | Messages waiting to be sent at `scheduled_for`.                                       |
| `reports`              | Abuse reports against users, messages or groups, with the decision and the evidence.  |
| `push_devices`         | One push token per session (device); deleted with the session.                        |
| `message_hides`        | "Delete for me": (user, message) pairs hidden for that user only.                     |

### Ownership and deletion

| Relationship                                                       | On delete | Why                                                          |
| ------------------------------------------------------------------ | --------- | ------------------------------------------------------------ |
| user → sessions, tokens, blocks, memberships                       | CASCADE   | Owned data (only relevant if an account is ever purged).     |
| session → push device                                              | CASCADE   | A token lives exactly as long as its session.                |
| message → hides; user → hides                                      | CASCADE   | Personal state about a message.                              |
| report → message, conversation                                     | SET NULL  | The report (and its copy of the text) outlives a purge.      |
| user → messages, attachments (as author)                           | RESTRICT  | Accounts are deactivated and anonymised, never hard-deleted. |
| conversation → members, messages, pins, attachments, notifications | CASCADE   | Everything inside a conversation belongs to it.              |
| message → reactions, mentions, pin, thread replies, notifications  | CASCADE   | Meaningless without the message.                             |
| message → replies (`reply_to_id`), forwards (`forwarded_from_id`)  | SET NULL  | The reply stays; the quote becomes "unavailable".            |
| message → attachments                                              | SET NULL  | Files are removed by the cleanup job, never by the FK.       |

Soft deletion is used where history matters: deleted messages keep their row (so `seq` has no
holes and replies still point somewhere), deactivated users keep their id (so messages keep a
sender). Hard deletion happens only for disappearing messages (purge job) and expired tokens.

## Key design decisions

1. **UUIDv7 primary keys** (`@default(uuid(7))`, native `uuid` type, 16 bytes). They are
   generated without a round trip and are time-ordered, so B-tree inserts stay append-mostly
   instead of random like UUIDv4. IDs are safe to expose (unguessable, and they reveal no counts).
2. **Per-conversation sequence numbers.** Sending a message runs
   `UPDATE conversations SET last_seq = last_seq + 1 ... RETURNING last_seq` and inserts the
   message with that `seq`, in one transaction. The row lock serialises concurrent sends to the
   same conversation and yields a gap-free total order (1, 2, 3, …) that all clients agree on.
   That order drives pagination, read receipts, unread counts and offline sync. Timestamps can't
   do this: clocks collide and skew.
3. **Receipts are high-water marks, not rows.** `conversation_members.last_read_seq` /
   `last_delivered_seq` store "everything up to N". Marking 500 messages read is one row update.
   Per-message state is derived: a message is READ for a member if `last_read_seq >= seq`.
   Unread count = `conversations.last_seq - member.last_read_seq` (O(1), no counting). The
   member's own messages advance their own `last_read_seq`, so they never count as unread.
4. **Database-enforced uniqueness for business rules.**
   - One direct conversation per pair: `direct_key = "<min(userA,userB)>:<max(…)>"`, unique.
     Concurrent "start chat" requests cannot create duplicates (covered by a test).
   - Idempotent sends: `UNIQUE (sender_id, client_message_id)`. A retried send returns the
     existing row instead of creating a new one.
   - Idempotent notifications: `UNIQUE (dedupe_key)`, so job retries cannot notify twice.
   - One push token per device and one device per token: `push_devices (session_id)` and
     `(token)` are both unique, so a token can never deliver to two accounts.
   - One open report per reporter and target: `reports (open_key)` UNIQUE, set while the report
     is open and cleared when it is decided.
   - "Delete for me" is idempotent: `message_hides` has the primary key `(user_id, message_id)`.
5. **Per-user views of shared rows.** "Delete for me" and "clear chat" never touch the message:
   a hide row and a `cleared_seq` mark filter the user's own reads (history, search, pins,
   previews, sync). Everyone else keeps the shared timeline, and `seq` stays gap-free.
6. **Trigram search in PostgreSQL** (`pg_trgm` GIN indexes on usernames, display names, group
   titles and message content). This gives substring search that works for any language,
   including Arabic, without an extra search cluster (ADR-0007).
7. **Timestamps are `timestamptz(3)`**: stored in UTC, with millisecond precision, the same as
   JavaScript's `Date`. The connection pins `TimeZone=UTC`. The Prisma pg adapter sends UTC
   wall-clock time without an offset, which a non-UTC session would shift. This was caught by a
   test against a server in `Africa/Cairo`, and is now covered by `prisma.service.int-spec.ts`.

## Indexes and the queries they serve

| Index                                                         | Query                                                                                                                                                       |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messages (conversation_id, seq)` UNIQUE                      | Timeline pages: `WHERE conversation_id = $1 AND seq < $cursor ORDER BY seq DESC LIMIT n`; catch-up `seq > $x ORDER BY seq`. Also guarantees seq uniqueness. |
| `messages (sender_id, client_message_id)` UNIQUE              | Idempotency lookup on retry.                                                                                                                                |
| `messages (thread_root_id, seq)`                              | Thread view.                                                                                                                                                |
| `messages (conversation_id, updated_at)`                      | Sync: changes since a token (`updated_at >= t` as the index condition, see docs/performance.md).                                                            |
| `messages (created_at, id)`                                   | Message search newest first: the planner walks recent messages and stops at the page size when a term is common.                                            |
| `messages (expires_at)`                                       | Purge of disappearing messages.                                                                                                                             |
| `messages (reply_to_id)`, `(forwarded_from_id)`               | FK maintenance when messages are purged (avoids a full scan per deleted row).                                                                               |
| `messages USING gin (content gin_trgm_ops)`                   | Message search (`ILIKE '%term%'`), restricted to the user's conversations.                                                                                  |
| `conversation_members (conversation_id, user_id)` PK          | Membership/authorization check on every conversation-scoped request.                                                                                        |
| `conversation_members (user_id, conversation_id)`             | "My conversations", contacts, sync: index-only scans by user.                                                                                               |
| `conversations (direct_key)` UNIQUE                           | Find-or-create a DM.                                                                                                                                        |
| `users (email)`, `users (username)` UNIQUE                    | Login, profile lookup, mention resolution.                                                                                                                  |
| `users USING gin (username/display_name trgm)`                | User search.                                                                                                                                                |
| `sessions (user_id, revoked_at)`                              | List / revoke a user's active sessions.                                                                                                                     |
| `refresh_tokens (token_hash)` UNIQUE                          | Refresh: lookup by hash.                                                                                                                                    |
| `refresh_tokens (expires_at)`, `one_time_tokens (expires_at)` | Cleanup job.                                                                                                                                                |
| `notifications (user_id, created_at DESC, id DESC)`           | Notification feed with a keyset cursor.                                                                                                                     |
| `notifications (user_id, read_at)`                            | Unread count, mark-all-read.                                                                                                                                |
| `attachments (message_id, created_at)`                        | Attachments of a message; orphan cleanup (`message_id IS NULL AND created_at < …`).                                                                         |
| `attachments (uploader_id, size_bytes)`                       | Storage quota: `SUM(size_bytes)` per user as an index-only scan.                                                                                            |
| `scheduled_messages (status, scheduled_for)`                  | Recovery sweep for due schedules.                                                                                                                           |
| `push_devices (user_id)`                                      | Devices of a recipient when a push goes out.                                                                                                                |
| `message_hides (user_id, hidden_at)`                          | Sync: messages I hid since a token.                                                                                                                         |
| `message_hides (message_id)`                                  | Fan-out: who hid this message (edits and reactions are not sent to them).                                                                                   |
| `reports (status, created_at)`                                | The moderation queue, oldest open report first.                                                                                                             |
| `reports (target_user_id)`                                    | Open reports against a person, shown to moderators.                                                                                                         |
| `user_blocks (blocker_id, blocked_id)` PK + `(blocked_id)`    | "Is there a block between A and B?" in both directions.                                                                                                     |

Two tests in `test/integration/schema.int-spec.ts` assert with `EXPLAIN` that the timeline and
the search indexes are usable.

## Expected query patterns

- **Hot path (per message sent):** membership check (PK), block check for DMs (PK), sequence
  bump (update of one row), insert message, update sender's `last_read_seq`. That is one
  transaction of a few index-backed statements.
- **Opening a conversation:** latest 50 messages by `(conversation_id, seq)`, then earlier pages
  by cursor. Constant cost per page, whether the conversation has 100 messages or 100,000
  (unlike `OFFSET`).
- **Conversation list:** memberships by `user_id` joined to conversations, sorted by
  `last_activity_at`, with unread counts computed from `last_seq - last_read_seq`. No
  per-conversation counting queries.
- **Read receipt:** `UPDATE conversation_members SET last_read_seq = $seq … WHERE … AND
last_read_seq < $seq`. A no-op if not advancing, so duplicate or late acknowledgements cost
  nothing.

## Scalability limits and what changes when they are hit

| Concern                                        | Limit today                                                                                                                  | Next step                                                                                                                                      |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Very busy single conversation                  | Sends are serialised by the `conversations` row lock (a few ms each) — roughly hundreds of messages/second per conversation. | Allocate seq from a Redis counter, or move to a per-conversation "bucket" design. Groups are capped at 256 members, which keeps this far away. |
| 1M+ messages overall, 100k in one conversation | Timeline and catch-up are index range scans — unaffected.                                                                    | Partition `messages` by `conversation_id` hash or by time when the table reaches hundreds of millions of rows.                                 |
| Message search                                 | Trigram GIN grows with content; search is filtered to the user's conversations.                                              | Move to OpenSearch/Meilisearch behind the existing `SearchService` interface (ADR-0007).                                                       |
| `seq` type                                     | `integer`: 2.1 billion messages _per conversation_.                                                                          | Not a realistic limit.                                                                                                                         |
| Users with thousands of conversations          | The conversation list sorts in memory after an index lookup on `user_id`.                                                    | Denormalise `last_activity_at` onto `conversation_members` with an index `(user_id, last_message_at)`.                                         |
| 100k concurrent users                          | The database sees only writes and history reads; presence and fan-out live in Redis/Socket.IO.                               | Read replicas for history; PgBouncer in transaction mode (Prisma supports it).                                                                 |

## CHECK constraints

Prisma cannot model CHECK constraints, so they are added in SQL at the end of the migration that
creates the columns. Prisma leaves them alone (`npm run db:drift` confirms the schema and the
database agree).

| Constraint                                 | Rule                                                                  |
| ------------------------------------------ | --------------------------------------------------------------------- |
| `users_email_lowercase_chk`                | `email = lower(email)`, making the unique index case-insensitive.     |
| `users_username_format_chk`                | `^[a-z0-9_]{3,30}$`.                                                  |
| `users_display_name_not_blank_chk`         | Not empty or whitespace.                                              |
| `sessions_expiry_after_creation_chk`       | `expires_at > created_at`.                                            |
| `sessions_revocation_consistent_chk`       | `revoked_at` and `revoked_reason` are both set or both null.          |
| `user_blocks_not_self_chk`                 | Cannot block yourself.                                                |
| `conversations_type_shape_chk`             | DIRECT ⇒ `direct_key` set, no title; GROUP ⇒ non-blank title, no key. |
| `conversations_message_ttl_range_chk`      | Disappearing timer between 5 s and 1 year.                            |
| `conversation_members_receipts_chk`        | `last_delivered_seq >= last_read_seq >= 0`.                           |
| `conversation_members_cleared_seq_chk`     | `cleared_seq >= 0`.                                                   |
| `conversation_members_draft_not_empty_chk` | An empty draft is NULL, never `''`.                                   |
| `messages_seq_positive_chk`                | `seq > 0`.                                                            |
| `messages_text_has_content_chk`            | A TEXT message has content unless deleted.                            |
| `messages_content_not_empty_chk`           | Content is never an empty or whitespace string.                       |
| `messages_system_has_event_chk`            | SYSTEM messages carry `system_event`.                                 |
| `messages_not_own_thread_root_chk`         | A message is not its own thread root.                                 |
| `message_reactions_emoji_length_chk`       | 1–32 characters.                                                      |
| `attachments_*_chk`                        | Positive size, dimensions and duration.                               |
| `reports_has_target_chk`                   | A report targets a user, a message or a conversation.                 |
| `reports_resolution_chk`                   | Open ⇔ no `resolved_at`.                                              |
| `reports_not_self_chk`                     | Nobody reports themselves.                                            |
| `reports_open_key_only_open_chk`           | Only open reports hold an `open_key`.                                 |
| `push_devices_token_not_empty`             | A push token is never empty.                                          |

## Working with migrations

```bash
npm run db:migrate              # create + apply a migration in development, then regenerate the client
npm run db:migrate:create       # create only (to hand-edit SQL, e.g. CHECK constraints)
npm run db:migrate:deploy       # apply pending migrations (CI, production)
npm run db:migrate:status
npm run db:drift                # exit code 2 if schema.prisma and the database differ
```

- Prisma 7's `migrate dev` no longer runs `generate`; `npm run db:migrate` does both.
- Integration/e2e tests run `prisma migrate deploy` against `chat_test` automatically
  (`test/global-setup.ts`) and truncate tables between tests (`test/utils/database.ts`).
- Migrations are forward-only in production. Each migration must be backward compatible with
  the previous release (expand → migrate → contract) so rolling deploys work.
- **Enum values are the exception.** `20261003150000_video_attachments` adds `VIDEO` to
  `attachment_kind` and `message_type`. The release before it can run on the new schema, but its
  Prisma client cannot read rows that use the new value: after the first video is sent, roll
  back only to a release that knows `VIDEO`. (`ALTER TYPE … ADD VALUE` runs in its own migration
  because PostgreSQL cannot use a new enum value in the transaction that adds it.)
