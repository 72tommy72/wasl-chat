# Performance

How the hot paths were measured on realistic data, what was slow, what changed, and what is
still known to cost something. Load and throughput are in `docs/load-testing.md`; this document
is about the cost of single operations.

## Method

- **Dataset** (`npm run perf:seed`, `perf/seed.sql`): 20,000 users, 500 groups (20–219
  members), about 21,000 direct conversations, 815,000 messages over 90 days, 50,500 reactions,
  20,000 attachments, 68,000 notifications, 2,000 blocks. One "heavy" user (`perf_u1`) is in
  every group and in 1,000 direct conversations (1,500 conversations in total); a regular user
  (`perf_u777`) is in 6. Message texts mix English and Arabic words, so trigram statistics are
  realistic. 544 MB on disk.
- **Probe** (`npm run perf:probe`, `perf/probe.mjs`): each operation 20 times, one at a time,
  after one warm-up call, against the production build (`NODE_ENV=production`, JSON logs at
  `warn`). Latencies are end to end (HTTP, auth, validation, every query, serialisation).
- **Database view**: `pg_stat_statements` (time per statement) and `auto_explain` (actual plans
  of every statement over 15 ms), enabled on the perf database only.
- **Machine**: 2 vCPUs, 7 GB RAM; API, PostgreSQL 16 and Redis on the same host. PostgreSQL
  with `shared_buffers=1GB`, `effective_cache_size=4GB`, `random_page_cost=1.1` (SSD),
  `work_mem=8MB`. Absolute numbers depend on this host; the before/after ratios are the point.

## Results

Milliseconds, p50 and p95 of 20 runs.

| Operation                                            | Before p50 | Before p95 | After p50 | After p95 |
| ---------------------------------------------------- | ---------: | ---------: | --------: | --------: |
| GET /conversations (heavy, first page of 50)         |       53.8 |       77.8 |      29.7 |      35.1 |
| GET /conversations (heavy, pages 2–5: 4 requests)    |      233.5 |      270.8 |     122.7 |     150.7 |
| GET /conversations (regular user)                    |       34.4 |       44.2 |      11.4 |      15.7 |
| GET /conversations/:id (group with members)          |       15.6 |       20.9 |      16.8 |      23.7 |
| GET /conversations/:id/messages (latest 50)          |       12.2 |       16.8 |      12.2 |      17.5 |
| GET /conversations/:id/messages (older page)         |       11.2 |       18.5 |      13.8 |      16.3 |
| POST /conversations/:id/messages (group send)        |       26.5 |       42.0 |      28.2 |      47.7 |
| POST /conversations/:id/read                         |        6.5 |       17.4 |       8.5 |      16.8 |
| GET /messages/:id/receipts (group)                   |       10.1 |       11.2 |       9.7 |      12.0 |
| GET /sync/state (heavy)                              |       54.9 |       86.0 |      35.5 |      46.7 |
| GET /sync/changes (heavy, since a day ago)           |      125.6 |      170.3 |      43.9 |      61.3 |
| GET /search/messages?q=deploy (heavy, common word)   |  **500.6** |  **566.4** |  **10.2** |  **23.2** |
| GET /search/messages?q=probe message (heavy, phrase) |       10.7 |       18.3 |       9.7 |      11.9 |
| GET /search/messages?q=zzqx (heavy, no match)        |        8.9 |       10.8 |       5.8 |       9.7 |
| GET /search/messages?q=deploy (regular user)         |       18.7 |       23.4 |      15.4 |      19.2 |
| GET /search/users?q=perf_u12                         |       10.6 |       13.0 |      11.7 |      13.6 |
| GET /search/conversations?q=group 4                  |       68.5 |       99.4 |      32.8 |      45.2 |
| GET /notifications (heavy)                           |        5.1 |        7.1 |       4.0 |       4.9 |
| GET /notifications/unread-count (heavy)              |        3.9 |        6.6 |       3.6 |       8.5 |
| GET /users/:id (contact)                             |        4.8 |        5.7 |       5.1 |      10.6 |

Rows without a change are within run-to-run noise (about ±15 % on this shared host).

## Findings and fixes

### 1. Prisma's relation `_count` aggregated the whole membership table

The conversation list showed `memberCount` through `_count: { members: true }`. Prisma turns that
into a `LEFT JOIN` on a `GROUP BY` over **all** of `conversation_members`, then filters:

```
Merge Left Join (actual time=2.4..31.0 rows=51)
  -> Index Scan using conversations_pkey  (rows=51)
  -> GroupAggregate (rows=20838)
       -> Index Only Scan using conversation_members_pkey (rows=100527)
```

30 ms with 100,000 memberships, for every conversation list and search, and growing linearly
with the table: a scaling bug, not a constant cost. Counts now come from one
`groupBy … WHERE conversation_id IN (…)` (one index range per conversation): 0.9 ms.

### 2. Message search walked every message of a heavy user's conversations

For a common word the planner joined the user's 1,500 memberships with all their messages and
filtered 480,000 rows with `ILIKE` (526 ms). Forcing the trigram index instead still rechecked
59,000 candidate rows (210 ms). The query asks for the **newest** matches, so a new index on
`messages (created_at, id)` lets PostgreSQL walk recent messages backwards and stop at the 21st
match:

```
Limit (rows=21)
  -> Nested Loop (rows=22)
       -> Index Scan Backward using messages_created_at_id_idx on messages (rows=23)
       -> Index Only Scan using conversation_members_pkey (rows=1)
Execution Time: 1.5 ms
```

The planner still picks the trigram index for rare terms (40–50 ms for a 2–3 word phrase) and
the per-conversation scan for users with few conversations (7 ms), so all three shapes stay
fast. Measured: heavy/common 1.5 ms, heavy/rare 40 ms, regular/common 8 ms, regular/rare 7 ms.

### 3. Keyset predicates that indexes could not use

`(updated_at, id) > (t, i)` was written as `updated_at > t OR (updated_at = t AND id > i)`. With
only the OR, PostgreSQL could not use `updated_at` as an index condition, and `/sync/changes`
scanned every message of every conversation of the user (`Rows Removed by Filter: 339` per
conversation, 160 ms). It is now `updated_at >= t AND (updated_at > t OR id > i)`, so
`(conversation_id, updated_at)` serves it: 42 ms for 1,500 conversations, and the cost grows
with the number of conversations, not their history. The notification list got the same
rewrite.

### 4. A covering index for "my conversations"

Lookups by user used either `conversation_members (user_id)` plus heap fetches or, worse, a
full scan of the primary key `(conversation_id, user_id)` with the user as a filter. It is
replaced by `(user_id, conversation_id)`: every membership lookup by user is now an index-only
scan (visible in the contacts check, sync and search plans).

### 5. Fewer, better-shaped queries

- `/sync/state` loads memberships and conversations in one join instead of a relation load,
  which sent a second query with 1,500 bind parameters (55 → 36 ms).
- Conversation search: groups match on their title; direct conversations on the other person,
  whose id is part of `direct_key`, instead of joining the members of every conversation
  (59,350 joined rows discarded per search; 68 → 33 ms).

### Migrations

The index changes are three single-statement migrations using `CREATE INDEX CONCURRENTLY` /
`DROP INDEX CONCURRENTLY`, so deploying them takes no write lock on `messages` or
`conversation_members`. The new membership index is created before the old one is dropped.
(Prisma runs a file with a single statement outside a transaction, which `CONCURRENTLY`
requires.)

Phase 20 improved several of these further (relation joins, the JWT key, the notification
job): see `docs/load-testing.md`. With them, a message page takes 8 ms and `/sync/changes` 37 ms
in the same probe.

## Where the time goes now

- **Sending a message** is 1.6 ms of database time (10 statements, the slowest the insert at
  0.6 ms). The remaining ~25 ms are Prisma, the driver adapter and the event loop: each
  statement is a round trip with JavaScript-side query building. This path is measured under
  load in `docs/load-testing.md`.
- **The conversation list of a heavy user** sorts all of the user's memberships by the
  conversation's last activity (10 ms for 1,500). An index cannot serve an order taken from
  another table; denormalising `last_activity_at` into every membership would turn each message
  into N row updates. Accepted: the cost is linear in the user's own conversations.
- **`/sync/changes`** probes one index range per conversation of the user. A single global
  `(updated_at)` index would instead scan everyone's changes since the token, which grows with
  global traffic. Accepted for the same reason.

## Known limits

- Search ranking is newest-first only. A user in many conversations whose matches are all old,
  while their conversations are quiet, could make the backward walk long; the 15 s
  `statement_timeout` bounds it. If it shows up in `pg_stat_statements`, the remedy is a time
  window per page (search the last 30 days first, widen only when a page is not full).
- Trigram search cost grows with the number of candidate rows for medium-frequency phrases
  (tens of ms here). Full-text search or a search engine is the next
  step if search becomes a top query (ADR-0007).
- The numbers are for one API process. Throughput and behaviour under concurrency are in
  `docs/load-testing.md`.

## Reproducing

```bash
# A database whose name ends in _perf (the script refuses any other name).
PERF_DATABASE_URL=postgresql://chat:chat@localhost:5432/chat_perf npm run perf:seed

# Start the production build against it, with rate limits off for the probe.
npm run build
DATABASE_URL=postgresql://chat:chat@localhost:5432/chat_perf RATE_LIMIT_ENABLED=false \
  NODE_ENV=production PORT=3100 node dist/main.js

API_URL=http://127.0.0.1:3100 npm run perf:probe -- --runs 20
```

To see plans, enable `pg_stat_statements` and `auto_explain` (`shared_preload_libraries`) on the
perf server, then `ALTER DATABASE chat_perf SET auto_explain.log_min_duration = '15ms'` and
`auto_explain.log_analyze = on`.
