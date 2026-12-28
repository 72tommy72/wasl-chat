# Chat Backend

A production-grade, real-time chat backend: one-to-one and group conversations, realtime delivery
over Socket.IO, presence, typing, read receipts, photos, voice notes, videos and files, push
notifications, search, offline sync and abuse reporting. Built with NestJS, PostgreSQL (Prisma)
and Redis, tested against real infrastructure, and packaged as a container image with a CI/CD
pipeline.

## Features

- **Accounts:** registration with email verification, sign-in (Argon2id) with a CAPTCHA step-up
  after repeated failures (Turnstile or hCaptcha), short-lived access tokens with rotating
  refresh tokens and replay detection, password change and reset, per-device sessions that can
  be listed (with which device is online) and revoked, deactivation, admin suspension.
- **Conversations:** direct conversations (one per pair of users) and groups of up to 256
  members with owner, admin and member roles, ownership transfer, mute, group avatars, blocks,
  drafts synced across devices, "clear chat".
- **Messages:** idempotent sends (`clientMessageId`), gap-free per-conversation order (`seq`),
  edits, deletes for everyone (tombstones) and "delete for me", replies, threads, mentions,
  reactions, pins, forwarding, scheduled messages and disappearing messages.
- **Realtime:** Socket.IO with the same rules as REST (validate, authorize, persist, emit,
  acknowledge), events across API instances through the Redis adapter, presence for contacts,
  typing indicators, delivery and read receipts (read receipts can be turned off), multi-device
  state.
- **Files:** images, voice notes, videos and documents typed by content; audio and video
  containers parsed for their tracks, duration and size; images re-encoded (EXIF stripped,
  thumbnails) and video posters; ClamAV scanning; signed expiring download URLs with byte
  ranges for seeking; local disk or any S3-compatible bucket; per-user storage quota.
- **Notifications:** in-app notifications, push to every signed-in device through Firebase Cloud
  Messaging (Android, iOS, web), and email, through durable background jobs; no message content
  leaves the system.
- **Moderation:** users report messages, people and groups; administrators work a queue and
  can delete messages for everyone and suspend accounts; the reported text is kept as evidence.
- **Search and sync:** substring search over users, conversations and messages in any script
  (PostgreSQL trigram indexes); change-based sync for offline clients.
- **Operations:** health and readiness endpoints, structured JSON logs, Prometheus metrics (API
  and workers), OpenTelemetry tracing, an error-reporter port, graceful shutdown, degraded mode
  when Redis is down, rate limits on every write that reaches other users.

## Architecture

```text
 clients (web, mobile)                     ┌──────────────────────────────┐
   HTTPS /api/v1  ───────────────────────► │  API instances (stateless)   │──┐
   WebSocket /socket.io ◄────────────────► │  NestJS: REST + Socket.IO    │  │ enqueue
                                           └──────┬────────────┬──────────┘  │
                                                  │            │             ▼
                                         ┌────────▼───┐  ┌─────▼──────┐  ┌──────────────┐
                                         │ PostgreSQL │  │   Redis    │◄─┤ Workers      │
                                         │ all durable│  │ cache,     │  │ BullMQ jobs: │
                                         │ state      │◄─┤ presence,  │  │ mail, push,  │
                                         └────────────┘  │ limits,    │  │ media, notif.│
                                                         │ pub/sub,   │  │ maintenance  │
                                                         │ queues     │  └──────┬───────┘
                                                         └────────────┘         │
   optional providers: S3-compatible bucket (files) · FCM (push) · SMTP (mail) ◄┘
                       ClamAV (uploads) · Turnstile/hCaptcha (sign-in) · OTLP collector (traces)
```

- **Modular monolith** (ADR-0001): one NestJS application, one module per feature, deployable
  as API processes and worker processes from the same image.
- **PostgreSQL is the source of truth.** Invariants live in the database: unique constraints,
  CHECKs, row locks for ordering and membership, transactions around every multi-row change
  (docs/database.md, ADR-0005).
- **Redis holds what can be rebuilt**: caches, presence, rate-limit counters, the Socket.IO
  adapter and the job queues. When it is down the API keeps serving in degraded mode (ADR-0004).
- **A write is persisted before it is announced.** Realtime events are emitted after the
  transaction commits, and clients reconcile through `seq` and `/sync`, so a lost event never
  loses a message (docs/realtime.md, docs/sync.md).
- **The server trusts no client claim** about identity, roles, permissions, timestamps, ids of
  other resources or file types (docs/security.md).

## Technology

| Concern        | Choice                                                            | Notes                                                         |
| -------------- | ----------------------------------------------------------------- | ------------------------------------------------------------- |
| Runtime        | Node.js 24 LTS (≥ 24.11)                                          | Built-in Argon2 and `fetch`; Jest needs it for ESM (ADR-0001) |
| Framework      | NestJS 12 (Express 5), CommonJS build                             | Modules, DI, WebSockets, testing                              |
| Language       | TypeScript 6.0, strict                                            |                                                               |
| Database       | PostgreSQL 17 (16+), Prisma 7.10 with `@prisma/adapter-pg`        | Migrations, typed queries (ADR-0002)                          |
| Cache, queues  | Redis 7.4, ioredis 5, BullMQ 6                                    | ADR-0006                                                      |
| Realtime       | Socket.IO 4 with the Redis adapter                                | docs/realtime.md                                              |
| Images         | sharp 0.35 (libvips)                                              | docs/attachments.md                                           |
| Audio, video   | Own ISO-BMFF / EBML / WAV parsers (no ffmpeg)                     | Tracks, duration, size; docs/attachments.md                   |
| Object storage | AWS SDK v3 (`@aws-sdk/client-s3`, `lib-storage`)                  | Any S3-compatible service                                     |
| Push           | FCM HTTP v1 over `fetch`, service-account JWT (no Firebase SDK)   | docs/notifications.md                                         |
| Malware scan   | clamd `INSTREAM` over TCP                                         | docs/attachments.md                                           |
| Validation     | class-validator / class-transformer                               | Requests and environment                                      |
| Logging        | pino, pino-http, nestjs-pino                                      | JSON lines, redaction                                         |
| Metrics        | prom-client                                                       | docs/observability.md                                         |
| Tracing        | OpenTelemetry SDK, OTLP/HTTP (http, fetch, pg, ioredis)           | Off unless an endpoint is set                                 |
| API docs       | @nestjs/swagger (OpenAPI 3)                                       | `/docs` when `SWAGGER_ENABLED=true`                           |
| Tests          | Jest 30, ts-jest, Supertest, socket.io-client                     | docs/testing.md                                               |
| Quality        | ESLint 10 (typescript-eslint strict), Prettier, Husky, commitlint |                                                               |
| Delivery       | Docker (multi-stage), Docker Compose, GitHub Actions              | docs/deployment.md                                            |

## Web client and demo data

The web app is a separate project in [`../frontend`](../frontend) (Next.js, port 3001). `.env.example`
already allows it (`CORS_ORIGINS`, `WEB_APP_URL`). With the API running,
`npm run db:seed:demo` creates demo accounts and conversations (development only).

## Getting started

Requirements: **Node.js ≥ 24.11** (`nvm use` reads `.nvmrc`), npm, and Docker with Compose v2.

```bash
npm install                 # also generates the Prisma client and installs git hooks
cp .env.example .env        # Windows (cmd): copy .env.example .env
npm run infra:up            # PostgreSQL + Redis (+ an S3 emulator for the tests), waits until healthy
npm run db:migrate:deploy   # apply the migrations to the development database
npm run start:dev           # http://localhost:3000, API docs at http://localhost:3000/docs
```

```bash
curl http://localhost:3000/health/ready
# {"status":"up","checks":{"database":{"status":"up","latencyMs":2},"redis":{"status":"up","latencyMs":1}}}
```

In development, emails (verification, password reset) and pushes are printed to the log
(`MAIL_TRANSPORT=log`, `PUSH_TRANSPORT=log`), and background jobs run inside the API process
(`QUEUE_WORKERS_ENABLED=true`). To run them separately: `QUEUE_WORKERS_ENABLED=false` for the
API and `npm run start:worker:dev` in a second terminal.

**Production-like run in containers** (builds the image, migrates, starts the API and a worker):

```bash
JWT_ACCESS_SECRET=$(node -e "console.log(require('crypto').randomBytes(64).toString('base64url'))") \
  docker compose --profile app up -d --build
```

See docs/deployment.md for production configuration, rollout and scaling.

## Scripts

| Script                                            | What it does                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------ |
| `npm run start:dev`                               | API in watch mode                                                        |
| `npm run start:worker:dev`                        | Worker process in watch mode                                             |
| `npm run build`                                   | Compile to `dist/`                                                       |
| `npm run start:prod` / `start:worker`             | Run the compiled API / worker (`node --enable-source-maps dist/….js`)    |
| `npm run typecheck`                               | `tsc --noEmit` over sources, tests and configs                           |
| `npm run lint` / `lint:fix`                       | ESLint, zero warnings allowed                                            |
| `npm run format` / `format:check`                 | Prettier                                                                 |
| `npm test`                                        | Unit tests (no infrastructure needed)                                    |
| `npm run test:int` / `test:e2e`                   | Integration / end-to-end tests (real PostgreSQL and Redis)               |
| `npm run test:all`                                | All three suites                                                         |
| `npm run test:cov` / `test:cov:all`               | Coverage of the unit tests / of all suites, with thresholds (CI)         |
| `npm run verify`                                  | Typecheck, lint, format check, all tests, build: what a change must pass |
| `npm run db:migrate`                              | Create and apply a migration from schema changes (development)           |
| `npm run db:migrate:create`                       | Create a migration without applying it (to edit its SQL first)           |
| `npm run db:migrate:deploy` / `db:migrate:status` | Apply pending migrations / show their state                              |
| `npm run db:drift`                                | Fail if the database differs from `schema.prisma`                        |
| `npm run db:studio`                               | Prisma Studio                                                            |
| `npm run infra:up` / `infra:down` / `infra:logs`  | PostgreSQL, Redis and the S3 emulator in Docker                          |
| `npm run smoke`                                   | Smoke test of a running deployment (docs/deployment.md)                  |
| `npm run perf:seed` / `perf:probe`                | Synthetic dataset and query-plan probe (docs/performance.md)             |
| `npm run perf:load:http` / `perf:load:sockets`    | Load tests (docs/load-testing.md)                                        |

## Configuration

All variables are validated at startup (`src/config/env.validation.ts`). The process refuses to
start on invalid configuration and lists every offending variable **by name**, never its value.
An empty value (`KEY=`) means "not set". `.env.example` documents each one; production
requirements are in docs/deployment.md.

| Variable                                   | Default                 | Description                                                                                   |
| ------------------------------------------ | ----------------------- | --------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                 | `development`           | `development`, `test` or `production` (stricter checks)                                       |
| `PORT`, `HOST`                             | `3000`, `0.0.0.0`       | HTTP server                                                                                   |
| `TRUST_PROXY`                              | `false`                 | Proxy hops in front of the API (`1`), `loopback`, or addresses; `true` refused in production  |
| `LOG_LEVEL`, `LOG_FORMAT`                  | `info`, `json`          | `pretty` is for development only                                                              |
| `DATABASE_URL`                             | required                | `postgresql://user:password@host:5432/db`                                                     |
| `DATABASE_POOL_SIZE`                       | `10`                    | Connections per process (1–200)                                                               |
| `REDIS_URL`                                | required                | `redis://[:password@]host:6379/0` (`rediss://` for TLS)                                       |
| `SOCKET_IO_REDIS_ADAPTER`                  | `true`                  | Broadcast realtime events across instances                                                    |
| `CORS_ORIGINS`                             | empty                   | Comma-separated exact origins; empty = no browser access from other origins                   |
| `SWAGGER_ENABLED`                          | `false`                 | Serve the API docs at `/docs`                                                                 |
| `JWT_ACCESS_SECRET`                        | required                | At least 32 characters; example values refused in production                                  |
| `JWT_ACCESS_TTL_SECONDS`                   | `900`                   | Access token lifetime (60–3600)                                                               |
| `REFRESH_TOKEN_TTL_DAYS`                   | `30`                    | Refresh token lifetime                                                                        |
| `SESSION_MAX_AGE_DAYS`                     | `90`                    | Absolute session lifetime                                                                     |
| `RATE_LIMIT_ENABLED`                       | `true`                  | Rate limits (docs/security.md)                                                                |
| `WEB_APP_URL`                              | `http://localhost:5173` | Base of the links in emails                                                                   |
| `MAIL_TRANSPORT`                           | `log`                   | `smtp` in production, `log` prints emails                                                     |
| `MAIL_FROM`, `SMTP_URL`                    | `Chat <no-reply@…>`, —  | Sender; `smtp(s)://user:pass@host:port` when `MAIL_TRANSPORT=smtp`                            |
| `CAPTCHA_PROVIDER`, `CAPTCHA_SECRET`       | `none`, —               | `turnstile` or `hcaptcha` and its secret: CAPTCHA after `CAPTCHA_AFTER_FAILURES` (5) failures |
| `PUSH_TRANSPORT`                           | `log`                   | `fcm` sends pushes; `log` records them                                                        |
| `FCM_SERVICE_ACCOUNT`                      | —                       | Firebase service-account JSON key (one line or base64) when `PUSH_TRANSPORT=fcm`              |
| `STORAGE_DRIVER`                           | `local`                 | `local` (a directory) or `s3` (a private bucket)                                              |
| `STORAGE_LOCAL_DIR`                        | `./storage`             | Root directory of the local driver                                                            |
| `S3_BUCKET`, `S3_REGION`                   | —, `us-east-1`          | Bucket for `STORAGE_DRIVER=s3`                                                                |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE`       | —, `false`              | Non-AWS services (R2, MinIO…); path style for MinIO and emulators                             |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | —                       | Static keys (both or neither); otherwise the AWS default chain                                |
| `MALWARE_SCANNER`                          | `none`                  | `clamav` scans uploads with clamd at `CLAMAV_HOST`:`CLAMAV_PORT` (`127.0.0.1:3310`)           |
| `STORAGE_QUOTA_BYTES`                      | `2147483648`            | Attachment bytes per user, `0` = unlimited                                                    |
| `MEDIA_URL_SECRET`                         | derived                 | Signs download URLs (derived from `JWT_ACCESS_SECRET` when unset)                             |
| `QUEUE_WORKERS_ENABLED`                    | `true`                  | Run background job workers in this process                                                    |
| `WORKER_HTTP_PORT`                         | —                       | Workers: port of their `/health` and `/metrics`                                               |
| `METRICS_TOKEN`                            | —                       | Enables `GET /metrics` behind this bearer token (16+ characters)                              |
| `OTEL_EXPORTER_OTLP_ENDPOINT`              | —                       | Turns tracing on (OTLP/HTTP); the standard `OTEL_*` variables apply                           |

## API

- **REST** under `/api/v1`, JSON only, `Authorization: Bearer <access token>` on everything
  except the public routes (registration, sign-in, token refresh, email verification, password
  reset, avatars and signed attachment URLs). The full description is the OpenAPI document at
  `/docs` (`SWAGGER_ENABLED=true`); a contract test keeps it complete.
- **Errors** have one shape, and clients branch on `error.code` (ADR-0003):

  ```json
  {
    "error": {
      "statusCode": 404,
      "code": "CONVERSATION_NOT_FOUND",
      "message": "Conversation not found",
      "requestId": "…",
      "timestamp": "…",
      "path": "/api/v1/conversations/…"
    }
  }
  ```

  Validation failures are `422 VALIDATION_FAILED` with per-field `details`; unknown fields are
  refused. Server errors never include internals.

| Area                   | Routes (under `/api/v1`)                                                                                                                                                                  | Docs                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Auth and sessions      | `/auth/register`, `/login`, `/refresh`, `/logout`, `/logout-all`, `/verify-email`, `/forgot-password`, `/reset-password`, `/change-password`, `/sessions`, `/sessions/current/push-token` | docs/auth.md, docs/multi-device.md, docs/notifications.md |
| Users                  | `/users/me` (profile, read-receipts setting), `/users/:userId`, `/users/by-username/:username`, blocks, avatar, deactivation                                                              | docs/security.md, docs/realtime.md                        |
| Conversations          | `/conversations`, members, roles, leave, ownership transfer, mute, avatar, `draft`, `clear`                                                                                               | ADR-0005, docs/multi-device.md                            |
| Messages               | `/conversations/:id/messages`, edit, delete, `hide` (delete for me), forward, reactions, pins, threads, receipts, `/scheduled-messages`                                                   | docs/messages.md                                          |
| Receipts               | `/conversations/:id/read`, `/conversations/:id/delivered`                                                                                                                                 | docs/realtime.md                                          |
| Attachments            | `/conversations/:id/attachments`, `/attachments/:id` (+ signed `/content`, `/thumbnail`), video poster `PUT /attachments/:id/thumbnail`                                                   | docs/attachments.md                                       |
| Reports                | `/reports`; administrators: `/admin/reports`, `/admin/reports/:id`                                                                                                                        | docs/security.md                                          |
| Notifications          | `/notifications`, `/notifications/unread-count`, read, read-all                                                                                                                           | docs/notifications.md                                     |
| Search                 | `/search/users`, `/search/conversations`, `/search/messages`                                                                                                                              | ADR-0007                                                  |
| Sync                   | `/sync/state`, `/sync/changes`                                                                                                                                                            | docs/sync.md                                              |
| Admin                  | `/admin/users/:userId/status`                                                                                                                                                             | docs/security.md                                          |
| Operations (no prefix) | `/health`, `/health/db`, `/health/redis`, `/health/ready`, `/metrics`                                                                                                                     | ADR-0004, docs/observability.md                           |

- **WebSocket** (Socket.IO, path `/socket.io`, token in the `auth` payload): client events
  `message.send`, `message.edit`, `message.delete`, `conversation.mark-read`,
  `conversation.mark-delivered`, `presence.subscribe`, `typing.start`, … each with an
  acknowledgement; server events `message.created`, `message.updated`, `message.deleted`,
  `reaction.*`, `message.pinned`, `conversation.*` (including `conversation.draft` and
  `conversation.cleared` for one's own devices), `message.hidden`, `presence.updated`, `typing`,
  `receipt.*`, `notification.created`, `sessions.changed`, `session.revoked`, `auth.expired`.
  Payloads, rooms and guarantees: docs/realtime.md.

## Project structure

```text
src/
  main.ts, worker.ts       entry points: API (HTTP + Socket.IO) and worker (jobs, health, metrics)
  tracing.ts               OpenTelemetry setup, loaded first by both entry points
  app.module.ts            root module: config, logging, global filter, pipe and guards
  app.setup.ts             HTTP pipeline shared with the e2e tests
  config/                  environment schema, validation, production checks
  common/                  errors, validation, logging, rate limiting, domain events, helpers
  infrastructure/          PrismaService and RedisService (connections and lifecycle)
  auth/                    registration, sign-in, tokens, sessions, password flows
  users/                   profiles, contacts, blocks, deactivation
  admin/                   account suspension
  conversations/           direct and group conversations, membership, roles, access checks
  timeline/                sequence numbers: the single writer of a conversation's order
  messages/                sending, editing, deleting, forwarding, reactions, pins, threads, scheduled
  receipts/                delivery and read positions
  realtime/                Socket.IO gateway, presence, typing, event emitter
  attachments/, avatars/   uploads, type detection, malware scanning, downloads with ranges
  media/, storage/         images (sharp), audio/video probes, signed URLs, local and S3 drivers
  notifications/, mail/    notifications, email templates and transports
  push/                    device tokens, FCM transport, push delivery jobs
  reports/                 abuse reports and the moderation queue
  search/, sync/           search behind an interface, offline sync
  jobs/                    BullMQ queues and workers
  observability/           metrics, error reporter, trace context, worker HTTP side
  health/                  health and readiness endpoints
  generated/prisma/        generated Prisma client (not committed)
prisma/                    schema.prisma and migrations
test/                      integration and e2e suites, utilities
perf/                      synthetic dataset, query probes, load tests
scripts/                   smoke test, image build helper
docs/                      guides and architecture decision records
.github/                   CI workflow, Dependabot
Dockerfile, docker-compose.yml
```

## Quality and tests

- **68 test suites, 641 tests**: unit tests with fakes, integration tests against real
  PostgreSQL, Redis, an S3 emulator, a real SMTP server and local servers speaking the FCM,
  Google OAuth, clamd and CAPTCHA protocols, and end-to-end tests of the whole application over
  HTTP and Socket.IO, including concurrency, security properties, degraded Redis, graceful
  shutdown and a cluster of two API instances. Coverage: 95.5 % statements, 81.6 % branches,
  96.4 % functions, 97.3 % lines, with thresholds enforced in CI (docs/testing.md).
- `npm run verify` before every change; Husky runs lint-staged on commit and typecheck plus unit
  tests on push; commit messages follow Conventional Commits (commitlint).
- Measured performance on a 2-vCPU machine with 815,000 messages: most reads 5–12 ms, ~280
  message-page reads or ~140 sends per second per API process, 14,000 realtime deliveries per
  second with none lost (docs/performance.md, docs/load-testing.md).

## Documentation

| Guide                                  | Contents                                                                                                                                 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [Database](docs/database.md)           | Data model, constraints, indexes, query patterns, migrations                                                                             |
| [Authentication](docs/auth.md)         | Tokens, passwords, flows, rate limits, CAPTCHA step-up, sessions                                                                         |
| [Multi-device](docs/multi-device.md)   | Sessions per device, what stays in sync, drafts, revocation                                                                              |
| [Messages](docs/messages.md)           | Sending, idempotency, ordering, edits, deletes, delete for me, clear chat, reactions, pins, threads, scheduled and disappearing messages |
| [Realtime](docs/realtime.md)           | Socket.IO connection, events, delivery guarantees, presence, typing, receipts and their privacy setting                                  |
| [Attachments](docs/attachments.md)     | Uploads, accepted types, audio and video, malware scanning, signed URLs and ranges, avatars, local and S3 storage                        |
| [Notifications](docs/notifications.md) | Rules, API, channels, push through FCM                                                                                                   |
| [Sync](docs/sync.md)                   | Offline reconciliation                                                                                                                   |
| [Redis](docs/redis.md)                 | What lives in Redis, keys, failure behaviour                                                                                             |
| [Security](docs/security.md)           | Threat model, controls, limits, abuse reports, accepted risks                                                                            |
| [Performance](docs/performance.md)     | Seeded dataset, query plans, optimisations                                                                                               |
| [Load testing](docs/load-testing.md)   | Throughput, fan-out, soak, bottlenecks, scaling                                                                                          |
| [Observability](docs/observability.md) | Logs, metrics, alerts, health checks, error reporting, tracing                                                                           |
| [Testing](docs/testing.md)             | Suites, conventions, what protects what, coverage                                                                                        |
| [Deployment](docs/deployment.md)       | Images, production configuration, rollout, probes, scaling, CI/CD                                                                        |

Architecture decisions:

- [ADR-0001](docs/adr/0001-modular-monolith-on-nestjs-12.md): Modular monolith on NestJS 12 (CommonJS), Node 24, TypeScript 6
- [ADR-0002](docs/adr/0002-prisma-with-pg-driver-adapter.md): Prisma 7 with the pg driver adapter, no repository layer
- [ADR-0003](docs/adr/0003-api-error-contract.md): API error contract
- [ADR-0004](docs/adr/0004-dependency-failure-policy.md): Dependency failure policy and health endpoints
- [ADR-0005](docs/adr/0005-conversation-membership-and-timeline.md): Conversation membership, roles and the timeline
- [ADR-0006](docs/adr/0006-background-jobs-with-bullmq.md): Background jobs with BullMQ, used directly
- [ADR-0007](docs/adr/0007-search-in-postgresql.md): Search in PostgreSQL with trigram indexes, behind an interface

## Known limitations

Deliberately out of scope or not built yet:

- **No end-to-end encryption.** The server can read messages; adopting E2EE (Signal protocol,
  MLS) changes key management, multi-device, search, previews and moderation, so it is a product
  decision rather than a feature to add (docs/security.md, accepted risks).
- **No server-side media transcoding.** Audio and video are stored as uploaded (after their
  containers are checked); video posters come from the client (docs/attachments.md).
- **Malware scanning needs a ClamAV daemon** and scans at upload only; it is off by default.
- **Push goes through FCM only** (which also reaches iOS and browsers); direct APNs or VAPID
  Web Push are not implemented (docs/notifications.md).
- **Tracing has no Nest or Express spans**: their instrumentations do not support Nest 12 yet;
  request spans are named by route and have their database and Redis spans as children
  (docs/observability.md).
- **Container image and CI workflow** were verified on stand-in images in the development
  sandbox; their first run on GitHub is the remaining check (docs/deployment.md).

## Troubleshooting

| Symptom                                                               | Fix                                                                                                                                      |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `npm ERR! notsup Unsupported engine` on install                       | Use Node 24.11+ (`nvm install 24 && nvm use`).                                                                                           |
| Jest: `Must use import to load ES Module …@nestjs/common`             | Run tests through the npm scripts (they add `--experimental-vm-modules`). The `ExperimentalWarning` is expected.                         |
| `Invalid environment configuration: - DATABASE_URL is required`       | Create `.env` from `.env.example`. The message names every invalid variable.                                                             |
| App exits with `Database is unreachable; refusing to start`           | `npm run infra:up`, then check `DATABASE_URL` host, port and credentials.                                                                |
| Requests answer 500 and the log says `The table … does not exist`     | Apply the migrations: `npm run db:migrate:deploy`.                                                                                       |
| `/health/ready` says `degraded`                                       | Redis is down or `REDIS_URL` is wrong. The app keeps running and reconnects automatically.                                               |
| Integration/e2e tests fail with `database "chat_test" does not exist` | The Postgres volume predates the init script. Run `docker compose exec postgres createdb -U chat chat_test` or `docker compose down -v`. |
| `prisma generate` fails with `403` fetching from `binaries.prisma.sh` | A proxy or firewall blocks Prisma's engine CDN. Allow the host, or set `PRISMA_ENGINES_MIRROR`.                                          |
| The API container exits: example value from `.env.example`            | Compose reads `.env`: set a real `JWT_ACCESS_SECRET` for the production-mode containers.                                                 |
| `EADDRINUSE :::3000`                                                  | Another process uses the port. Stop it or set `PORT`.                                                                                    |
| S3 suites fail with `ECONNREFUSED 127.0.0.1:9000`                     | The S3 emulator is not running: `npm run infra:up` (or point `TEST_S3_ENDPOINT` at another S3-compatible endpoint).                      |
| Pushes are not sent; the log says `PUSH_TRANSPORT=log`                | Set `PUSH_TRANSPORT=fcm` and `FCM_SERVICE_ACCOUNT`; `chat_push_deliveries_total{outcome="failed"}` shows provider refusals.              |
| Uploads answer `503 SCAN_UNAVAILABLE`                                 | `MALWARE_SCANNER=clamav` but clamd is unreachable, or a file exceeds its `StreamMaxLength` (set `100M`).                                 |
