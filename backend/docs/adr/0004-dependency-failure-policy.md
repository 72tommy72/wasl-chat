# ADR-0004: Dependency failure policy and health endpoint semantics

- Status: Accepted
- Date: 2026-09-26
- Phase: 0

## Context

The service depends on PostgreSQL (all durable state) and Redis (presence, caching, rate limits,
and later BullMQ and the Socket.IO adapter). Orchestrators need endpoints that answer two
separate questions: "is the process alive?" (restart it if not) and "should it receive traffic?".
Conflating them causes restart storms during a database outage.

## Decision

**PostgreSQL is a hard dependency.**

- At startup, `PrismaService` runs `SELECT 1`. If that fails, the process logs `fatal` and exits
  with code 1 (typically in under a second when the host is unreachable).
- `/health/ready` answers `503 down` while PostgreSQL is unreachable.

**Redis is a soft dependency.**

- An unreachable Redis does not block startup. `RedisService` logs a warning, keeps reconnecting
  in the background (capped backoff, 200 ms → 5 s) and logs only the first error of an outage.
- Commands fail immediately while disconnected (`enableOfflineQueue: false`,
  `maxRetriesPerRequest: 1`), so callers can degrade instead of piling up in memory.
- `/health/ready` answers `200 degraded`: the instance keeps serving and monitoring should alert.
- BullMQ and the Socket.IO adapter have their own connections (ADR-0006, `docs/realtime.md`)
  under the same rule: nothing at startup or shutdown waits for Redis. Recurring jobs are
  registered in the background and again on every reconnect; workers log one line per outage
  and are force-closed at shutdown when disconnected. `degraded-redis.e2e` boots the whole
  application with every Redis connection pointing nowhere and checks sign-in, messaging,
  sockets, logout and mail (boot under 2 s, shutdown about 100 ms).

**External providers** (added later, same principle: each fails in the direction that keeps users
safe, and none is part of readiness, so an outage of one never takes instances out of rotation):

| Provider           | When it is down                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| SMTP               | Email jobs retry (5 attempts, backoff), then go to the dead letters                               |
| FCM                | Push jobs retry only the devices that failed; in-app notifications and email are unaffected       |
| S3 bucket          | Uploads and downloads of files fail with 5xx (`chat_errors_total`); messaging without files works |
| ClamAV             | **Fail closed**: non-image uploads answer `503 SCAN_UNAVAILABLE`; images still work               |
| Turnstile/hCaptcha | Sign-in falls back to the plain failure limits: never open, and never locking everyone out        |
| OTLP collector     | Spans are dropped by the exporter; requests never wait for it                                     |

**Endpoints** (outside `/api/v1`, `Cache-Control: no-store`, not request-logged):

| Endpoint            | Checks                     | 200                | 503                          |
| ------------------- | -------------------------- | ------------------ | ---------------------------- |
| `GET /health`       | nothing (process liveness) | `{"status":"up"}`  | —                            |
| `GET /health/db`    | `SELECT 1`, 2 s timeout    | `up`               | `down` (timeout/unavailable) |
| `GET /health/redis` | `PING`, 2 s timeout        | `up`               | `down`                       |
| `GET /health/ready` | both                       | `up` or `degraded` | `down` (PostgreSQL down)     |

- Use `/health` for liveness probes and `/health/ready` for readiness / load-balancer checks.
- Failure responses carry only a coarse `reason` (`timeout` | `unavailable`). The underlying error
  (which can name hosts or users) is logged, never returned, because these endpoints are public.

**Shutdown.** On SIGTERM/SIGINT, Nest runs the destroy hooks (HTTP server, Redis `QUIT`, database
pool) and exits with code 0. New requests during shutdown get `503` (`return503OnClosing`).
`useProcessExit` is required so pino flushes its last log lines. Re-raising the signal was
verified to drop them.

## Consequences

- A database outage marks instances unready without restarting them. A Redis outage keeps the API
  up with degraded Redis-backed features.
- Each `/health/db` call performs a real query. The endpoints should be reachable only from the
  internal network or be rate limited (Phase 10). This is tracked as a known risk.
