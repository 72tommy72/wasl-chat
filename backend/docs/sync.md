# Offline sync

Clients that keep a local copy (mobile apps, desktop) reconcile it in two steps whenever they
come back online. Clients that do not keep a copy can ignore this and read history with
`GET /conversations/:id/messages`.

## 1. `GET /api/v1/sync/state`

```json
{
  "serverTime": "2026-10-01T18:00:00.000Z",
  "changesToken": "eyJ0Ijoi…",
  "unreadNotifications": 2,
  "conversations": [
    {
      "conversationId": "…",
      "type": "GROUP",
      "role": "MEMBER",
      "lastSeq": 418,
      "lastReadSeq": 410,
      "lastDeliveredSeq": 418,
      "unreadCount": 8,
      "mutedUntil": null,
      "clearedSeq": 0,
      "draft": "see you at 8",
      "draftUpdatedAt": "…",
      "lastActivityAt": "…",
      "settingsUpdatedAt": "…"
    }
  ]
}
```

- This is **every** conversation the user is in. A conversation stored locally but missing here
  was left, or the user was removed: delete it locally.
- Read positions, unread counts, mute and the draft are taken from here, as the server's view.
- `clearedSeq` > 0: the user cleared this chat's history up to that seq ("clear chat"); drop
  local messages up to it. `unreadCount` already ignores them.
- If `settingsUpdatedAt` is newer than the local copy, refetch `GET /conversations/:id` (title,
  description, avatar, disappearing timer, members).
- New messages per conversation are those with a seq between the local last seq and `lastSeq`.
  Step 2 delivers them, together with every other change.

## 2. `GET /api/v1/sync/changes?since=<token>&limit=200`

- Returns the messages created or changed since the token, across all the user's conversations,
  oldest change first: new messages (thread replies included), edits, deletions (tombstones with
  `deleted: true`), reaction changes, pins, thread reply counts.
- Messages the user hid for themselves ("delete for me") or cleared are never returned, even when
  someone edits or reacts to them later.
- With every page come the user's own changes since the token, each idempotent to apply:
  - `hidden: [{ conversationId, messageId }]`: delete these locally;
  - `cleared: [{ conversationId, clearedSeq }]`: drop local messages up to `clearedSeq`;
  - `drafts: [{ conversationId, draft, draftUpdatedAt }]`: the newest draft (`null` = none).
    Keep the local one only if it was edited after `draftUpdatedAt` and not yet saved.
- The client **upserts by message id**, then calls again with `nextToken` while `hasMore` is true.
- It stores the last `nextToken` for the next sync.
- First sync: use `changesToken` from `/sync/state`. To rebuild from scratch, load history per
  conversation, then start from a fresh `changesToken`.
- A token older than **30 days** is refused with `410 SYNC_TOKEN_EXPIRED`: the client rebuilds
  (as above) instead of replaying a month of changes.

### How changes are found

- Every change to a message bumps `messages.updated_at`. That includes edits, deletions, thread
  replies (on the root), reactions and pins, which touch the message explicitly. The query uses
  the `(conversation_id, updated_at)` index, restricted to the caller's memberships.
- **Tokens never move past "now − 10 s"** once the client is caught up:
  - `updated_at` is set when a transaction writes, but the transaction may commit later. A
    plain "after the last timestamp I saw" cursor would skip such a late commit.
  - Holding the token 10 seconds back means changes from the last 10 seconds are sent again on
    the next sync (harmless with upserts), and a late commit is never lost. This is tested with
    a commit backdated by 5 seconds.
  - While paging through a backlog, the token follows the pages, so progress is guaranteed.
    The cost: more than a page of changes that all commit late, within the same 10 seconds, could
    in theory be skipped.
- **Disappearing messages that expired** are not reported. Clients delete them locally by
  `expiresAt`, and the server purges them.

## Realtime and sync together

- While connected, sockets push the same changes live (`docs/realtime.md`).
- After a reconnect, a client runs steps 1 and 2. Pushes received during the sync are upserted
  like everything else; ordering by `seq`, plus idempotent upserts, make the order of arrival
  irrelevant.
