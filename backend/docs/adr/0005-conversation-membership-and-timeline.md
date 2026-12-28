# ADR-0005: Conversation membership, roles and the timeline

- Status: Accepted
- Date: 2026-10-01
- Phase: 4

## Context

Conversations are either direct (exactly two users) or groups (up to 256 members, with an owner,
admins and members). Several invariants have to hold under concurrent requests: one direct
conversation per pair of users, exactly one owner per non-empty group, the member cap, and a
gap-free message order. Some product questions also need a single answer: what a new member can
see, what happens when the owner leaves, and what a deleted account leaves behind.

## Decision

**Database guarantees where possible.**

- One direct conversation per pair: `conversations.direct_key` (`"<smaller id>:<larger id>"`) is
  unique. Creating a direct conversation is "open or create". A request that loses the race catches
  the unique violation and returns the winner's row (200), so clients can always call it.
- Order: `conversations.last_seq` is bumped by `UPDATE … SET last_seq = last_seq + 1`. The row lock
  it takes serialises appends per conversation. `TimelineService` is the only code that allocates
  `seq`, for user messages and SYSTEM messages alike.

**Membership changes take the conversation row lock first, then read.**

Every add, remove, role change, transfer and leave runs in a transaction that starts with
`SELECT … FROM conversations WHERE id = $1 FOR UPDATE` and only then reads the memberships it
decides on. Under READ COMMITTED each statement sees the latest committed data, so the second
transaction in a race decides on the first one's result. This is what keeps the member cap and the
single-owner invariant true, for example when the owner and the only admin leave at the same time
(tested).

**Roles.**

| Action                                 | Member | Admin        | Owner         |
| -------------------------------------- | ------ | ------------ | ------------- |
| Rename, description, disappearing msgs | –      | ✓            | ✓             |
| Add members                            | –      | ✓            | ✓             |
| Remove a member                        | –      | members only | anyone        |
| Promote / demote admins                | –      | –            | ✓             |
| Transfer ownership                     | –      | –            | ✓ (→ admin)   |
| Leave                                  | ✓      | ✓            | ✓ (successor) |

In direct conversations, either participant can set disappearing messages. Titles, membership and
leaving are group-only (`422 NOT_A_GROUP`).

**Ownership succession.** When the owner leaves, the longest-standing admin becomes owner, or
else the longest-standing member. Ties on `joined_at` are broken by user id, so the outcome is
deterministic.

**Visibility.**

- Non-members get `404 CONVERSATION_NOT_FOUND` for every conversation endpoint, never 403, so ids
  cannot be probed.
- Members see the full history, including messages from before they joined (as in Slack and
  Telegram). New members start with `last_read_seq` at the current `last_seq`, so old history does
  not count as unread. A per-member "joined at seq" boundary (WhatsApp-style) would need filtering
  in every read path. It can be added later as a group setting if a product needs it.

**Blocks.** A block stops new direct conversations and adding the other user to a group, in both
directions. An existing direct conversation stays readable (it is history the user already has);
sending in it is refused by the messages module. Users who blocked each other can still be members
of the same group. Which user caused a `USER_BLOCKED` is not disclosed when adding several users.

**Leaving and deleted accounts.**

- Membership rows are deleted on leave or removal. The timeline keeps a SYSTEM message
  (`member_left`, `member_removed`, `ownership_transferred`, …), and clients render it in their own
  language from the structured `system_event`.
- When the last member leaves, the empty group is kept and not deleted, because reports and
  moderation may reference its messages. A maintenance job can purge memberless groups after a
  retention period.
- A deactivated account leaves all its groups (with ownership succession) through a
  `user.status-changed` subscriber that runs after the deactivation commits. It stays in its direct
  conversations, shown as "Deleted account". The subscriber is in-process; Phase 11 moves it to a
  durable job so that a crash right after deactivation cannot skip it.

**Conversation list.** Sorted by `last_activity_at` (set at creation and on every timeline entry,
never null) and then by id, with keyset pagination. A page is hydrated with a fixed number of
queries: memberships with their conversations, direct-conversation peers, blocks, and the latest
visible message of each conversation. That last query is a `LATERAL` index walk per conversation
that skips thread replies and expired messages. `unreadCount` is `last_seq - last_read_seq`, which
is O(1) and counts SYSTEM entries too.

## Consequences

- Concurrent membership changes to one group queue up behind its row lock. Each takes a few
  milliseconds, and groups are capped at 256 members, so the lock is not a bottleneck.
- Message sends take the same row lock, so a membership change and a send are ordered. The
  messages module checks membership after taking the lock, so a removed member cannot post.
- `unreadCount` is an upper bound when messages were deleted or expired. Exact counts would need
  a count query per conversation.
