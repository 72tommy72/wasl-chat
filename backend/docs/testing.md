# Testing

## Suites

| Suite       | Where                   | What it runs against                                                                                              | Command            |
| ----------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------ |
| Unit        | `src/**/*.spec.ts` (29) | Nothing external: pure logic and classes with fakes                                                               | `npm test`         |
| Integration | `test/integration` (12) | One real piece at a time: PostgreSQL, Redis, file system, S3, SMTP, and local stand-ins of FCM, clamd and CAPTCHA | `npm run test:int` |
| End to end  | `test/e2e` (27)         | The whole application over HTTP and Socket.IO                                                                     | `npm run test:e2e` |

`npm run test:all` runs all three in one process (`--runInBand`), `npm run test:cov:all` the
same with coverage and thresholds (CI), and `npm run verify` typecheck, lint, format, all tests
and the build, which is what a commit must pass.

Integration and end-to-end tests need PostgreSQL, Redis and the S3 emulator (`npm run
infra:up`). They use a separate database (`chat_test`, migrated by `test/global-setup.ts`),
Redis database 1, which the global setup flushes, and a fresh bucket per suite
(`TEST_S3_ENDPOINT`, default `http://127.0.0.1:9000`).

External providers are tested over their real protocols against local servers started by the
tests (`test/utils/fake-servers.ts`): an FCM HTTP v1 endpoint with a Google OAuth token endpoint
that verifies the service-account JWT signature, a clamd speaking `zINSTREAM`, a CAPTCHA
`siteverify`. SMTP uses a real SMTP server (`smtp-server`, with authentication). Only the
providers' own availability is not covered: a real Firebase project, a real clamd with
signatures, real CAPTCHA tokens.

## Conventions

- **Real infrastructure, no mocked database.** Constraints, locks, isolation and query plans are
  where the bugs are; a mocked Prisma client would test the mock. Unit tests fake only what is
  external to the class under test (Redis client, mail transport, BullMQ).
- **Every test creates its own users and conversations** (`createUser`, unique names). Suites do
  not depend on each other or on order, and a suite resets the database once at the start.
  Suites that enable rate limits clear the shared counters when they start and finish
  (`clearRateLimits`); the whole run also passes with the file order reversed.
- **Concurrency is tested with real concurrency**: `Promise.all` over HTTP requests or
  transactions (direct-conversation uniqueness, sequence numbers, idempotent sends, receipts,
  group member cap, ownership transfer, refresh-token rotation, one-time tokens).
- **Security properties are asserted as behaviour**, not as configuration: a revoked token gets
  401, a stranger gets 404, a log line does not contain the token.
- **A bug fix comes with the test that would have caught it**, checked to fail without the fix
  where practical (for example the time-zone regression, the upload temp files, the Socket.IO
  adapter across instances, the GIF polyglot).

## What protects what

| Area                       | Main tests                                                                                                                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Every route is protected   | `contract.e2e`: every operation in the OpenAPI document answers 401 without a token, except an explicit allowlist of public routes; docs and code agree on which routes need a token; every operation is documented                                                      |
| Cross-cutting attacks      | `security.e2e` (prototype pollution, parameter pollution, mass assignment, forged JWTs, enumeration, error hygiene, headers), `validation.pipe.spec`, `safe-text.spec`                                                                                                   |
| Authentication             | `auth.e2e`, `auth-tokens.int`, `session-cache.int`, `rate-limit.e2e`, `token.service.spec`, `password.service.spec`                                                                                                                                                      |
| Conversations and messages | `conversations.e2e`, `messages.e2e`, `advanced-messages.e2e`, `receipts.e2e`, `schema.int`                                                                                                                                                                               |
| Realtime                   | `realtime.e2e`, `presence.e2e`, `realtime-cluster.e2e` (two API instances and a worker), `realtime-adapter.int`                                                                                                                                                          |
| Files                      | `attachments.e2e`, `media.e2e` (audio, video, posters, ranges; once on disk, once on S3), `s3-storage.int`, `upload-cleanup.int`, `local-storage.service.spec`, `file-type.spec`, `media-probe.spec`, `byte-range.spec`                                                  |
| Push notifications         | `push.e2e` (devices, revocation, dead tokens, retries of failed devices only, the queue), `fcm-push.int` (OAuth JWT, payloads per platform, error mapping)                                                                                                               |
| Abuse protection           | `abuse-protection.e2e` (CAPTCHA step-up, malware scanning fail-closed), `security-providers.int`, `reports.e2e`                                                                                                                                                          |
| Personal state             | `personal-state.e2e` (delete for me, clear chat, drafts, read-receipt privacy, online devices, presence after leaving)                                                                                                                                                   |
| Background jobs            | `jobs.e2e`, `job-queues.int`, `job-workers.service.spec`                                                                                                                                                                                                                 |
| Failure of dependencies    | `degraded-redis.e2e` (Redis down at boot and during use: sign-in, messaging, sockets, logout, mail), `lifecycle.e2e` (graceful shutdown order), `redis.service.int`, `prisma.service.int`                                                                                |
| Query performance          | `schema.int` › indexes: `EXPLAIN` checks that the hot queries can use their indexes (docs/performance.md)                                                                                                                                                                |
| Configuration              | `env.validation.spec` (including production refusals and warnings)                                                                                                                                                                                                       |
| Observability              | `metrics.e2e` (token, route-pattern labels without ids, counters for sign-ins, messages, errors and sockets), `delivery-channels.int` (worker health and metrics, tracing setup and span naming), `all-exceptions.filter.spec`, `prisma.service.int` (pool size applied) |
| Email                      | `delivery-channels.int` (real SMTP server: authentication, text and HTML, refused recipients without addresses in errors), `transports.spec`                                                                                                                             |

## Coverage

Measured with `npm run test:cov:all` over the three suites:

| Statements | Branches | Functions |  Lines |
| ---------: | -------: | --------: | -----: |
|     95.5 % |   81.6 % |    96.4 % | 97.3 % |

68 suites, 641 tests: 29 unit suites (295 tests), 12 integration and 27 end-to-end suites.

Thresholds in `jest.coverage.config.js` (94 / 80 / 95 / 96) fail the run if coverage drops.
Branch coverage is the lowest number mostly because of TypeScript's decorator metadata, which
counts every controller parameter as a branch; the real uncovered branches are failure paths of
Redis and the file system (see below).

`src/main.ts` and `src/worker.ts` (process entry points), modules and DTO classes are excluded.

## Gaps closed in phase 19

- The OpenAPI-driven contract test above (a new public route can no longer slip in).
- **A real outage at boot**: the previous degraded-mode test replaced only the main Redis
  client. With every Redis connection down, the API never started listening (it waited for
  BullMQ to register the maintenance schedules) and logged five lines per second; shutting down
  during an outage took 10 seconds. Fixed and covered: boot in under 2 s, schedules registered
  when Redis comes back, one log line per outage, shutdown in about 100 ms.
- Rate limiter `peek` with and without Redis, and its memory bound; mail transports (no token in
  production logs); the upload temp-file sweeper; password rehash on login; reset confirming an
  unverified email; the "account exists" mail throttle; the presence heartbeat.

## Known gaps

- **Real providers**: FCM, clamd and the CAPTCHA services are exercised through local servers
  that speak their protocols, not the hosted services (see above). Tracing was checked once
  against a collector stub with real traffic; the export path is unit-tested, the
  instrumentation itself is the OpenTelemetry project's.
- **Docker image and CI workflow**: the images were built and smoke-tested here on stand-in base
  images (no Docker Hub access); the real base images and the GitHub-hosted workflow run first
  in CI itself (docs/deployment.md, "What was verified where"). `npm run smoke` is the
  deployment smoke test CI runs against the containers.
- **Load and soak behaviour** is measured, not asserted, in `docs/load-testing.md`.
- **Several Redis failure branches** (a command failing on an otherwise healthy connection) are
  covered by unit tests with fakes only.
