# Redis

Redis holds **shared, short-lived state** that every API instance needs: caches, counters,
presence and pub/sub. It never holds anything that cannot be rebuilt. Messages, memberships,
sessions and receipts live in PostgreSQL, so losing Redis entirely loses no data.

Redis is a **soft dependency** (ADR-0004):

- the API starts and serves without it, and `/health/ready` reports `degraded`;
- each feature below falls back as described;
- connections recover automatically.

## Connections

| Client               | Created by          | Settings                                                                                                                      |
| -------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| shared commands      | `RedisService`      | Fails fast while disconnected: no offline queue, one retry. Reconnects with 200 ms → 5 s backoff.                             |
| Socket.IO publisher  | `RealtimeIoAdapter` | Fails fast. Publish errors are caught (the adapter does not handle them, and an unhandled rejection would crash the process). |
| Socket.IO subscriber | `RealtimeIoAdapter` | Waits for Redis and re-subscribes automatically after a reconnect.                                                            |
| BullMQ               | queues/workers      | BullMQ's required settings (`maxRetriesPerRequest: null`).                                                                    |

On shutdown, connected clients `QUIT`. Clients that are not connected are dropped at once
(`disconnectTimeout` 500 ms), so shutdown never waits on an outage (tested).

## Keys

| Key                                 | Type          | TTL                 | Purpose                                                                                                  | If Redis is down                                                                  |
| ----------------------------------- | ------------- | ------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `auth:session:<id>` (+ `:gen`)      | string (JSON) | 30 s                | Session cache for per-request auth (generation-guarded cache-aside, invalidated after commit)            | Every request reads the session from PostgreSQL                                   |
| `rl:<rule>:<sha256(subject)>`       | counter       | window              | Fixed-window rate limits (Lua: `INCR` + `PEXPIRE` atomically). Subjects are hashed                       | Per-instance in-memory counters (weaker, never fail-open)                         |
| `presence:sockets:<userId>`         | sorted set    | 2 × 60 s, refreshed | Live sockets of a user (`<sessionId>/<socketId>`), scored by expiry; also tells which devices are online | Falls back to this instance's sockets (right for one instance); elsewhere offline |
| `presence:online`                   | sorted set    | —                   | userId → latest socket expiry, for the crash sweeper                                                     | —                                                                                 |
| `presence:sweep-lock`               | string        | ≈ sweep interval    | One instance sweeps at a time                                                                            | No sweep                                                                          |
| `typing:{<conv>:<user>}:throttle`   | string        | 3 s                 | Typing throttle (`SET NX PX`, Lua with the active key)                                                   | No throttle (the per-socket and per-user event limits still apply)                |
| `typing:{<conv>:<user>}:active`     | string        | 6 s                 | "Typing was broadcast": a stop is relayed only if this existed                                           | Every stop is relayed                                                             |
| `conv:<id>:members`                 | set           | 2 min               | Member list for realtime fan-out                                                                         | Fan-out reads members from PostgreSQL                                             |
| `conv:<id>:gen`                     | counter       | 24 h                | Invalidation generation (see below)                                                                      | —                                                                                 |
| `chat:<env>:socket.io#…` (channels) | pub/sub       | —                   | Socket.IO Redis adapter: room broadcasts across instances                                                | Local sockets still get every event; other instances catch up via REST            |
| `bull:<queue>:…`                    | BullMQ        | per job settings    | Durable background jobs (email, media, notifications, push, scheduled, maintenance)                      | Producers do the work in-process, without retries (ADR-0006)                      |

Pub/sub channels are not scoped by database number, so the Socket.IO channel prefix includes
`NODE_ENV`. That keeps a development server and the test suite apart on one Redis.

## Session and membership caches: why the generation

Both caches are cache-aside with one twist. A plain implementation has a race (shown for the member
list; for sessions, read "logout" for "removal" — a request in flight during a logout could put
the still-active session back into the cache for 30 s):

1. Reader R misses the cache and loads `[alice, bob, carol]` from PostgreSQL.
2. Carol is removed; the remover invalidates the cache.
3. R writes its old list back into the cache, and Carol receives the group's messages until the
   entry expires.

So every invalidation increments `conv:<id>:gen`. A reader records the generation before loading
and fills the cache only if it is unchanged; the comparison and the fill run atomically in Lua.
This is tested with a reader that is invalidated mid-load.

The cache is also:

- **invalidated after commit, before events are published**, so the push for the "member
  removed" event already sees the new list;
- **retried on reconnect**: an invalidation that fails because Redis is down is kept in memory
  and replayed when the connection is back;
- **short-lived** (2 min TTL), which bounds the damage if an invalidation is lost in a crash
  during an outage.

Authorization never reads this cache. "Is this user a member?" is always a primary-key lookup in
PostgreSQL.

## Socket.IO adapter

With `SOCKET_IO_REDIS_ADAPTER=true` (the default), every `to(room).emit`, `disconnectSockets` and
`socketsLeave` goes through Redis pub/sub and reaches the sockets of all instances. Tests boot two
API instances against the same database and Redis, and check that:

- a message sent on instance A reaches a socket on instance B;
- a logout on B disconnects the socket on A;
- presence changes made on A are seen on B;
- a member removed via B no longer receives pushes sent from A.

Without the adapter, these tests fail.

## Operations

- **Memory:** every key above has a TTL, except `presence:online`. That set is bounded by the
  number of users online in the last minute, and the sweeper prunes it.
- **Persistence:** not required for correctness. If Redis restarts empty (or a memory-only
  instance loses its data), sockets stay connected and presence is rebuilt the moment the
  connection is back, without waiting for the next heartbeat. Caches warm up again. Queued
  background jobs (ADR-0006) are lost with it: pending emails and pushes are not sent (users can
  ask for a new verification or reset email), while scheduled messages are not lost, because a
  sweep dispatches due ones from PostgreSQL every minute. Enable AOF (`appendonly yes`) in
  production to keep the queues across restarts.
- **Presence without Redis:** while the connection is down, each instance answers presence from
  its own sockets, so on a single instance online dots and "N active" stay correct and
  notifications still treat connected users as online. With several instances, users connected
  to another instance show as offline until Redis is back.
- **Scaling:** one Redis primary is plenty for this design. Past one primary, the next steps are
  the sharded Socket.IO adapter (`SSUBSCRIBE`, Redis 7) and Redis Cluster for the keys, which
  already use one key per entity.
