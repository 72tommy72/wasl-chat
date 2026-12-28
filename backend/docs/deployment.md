# Deployment

How the backend is built, tested in CI, packaged as container images and rolled out.

## Artifacts

One `Dockerfile`, two images:

| Image                  | Target    | Runs                                                               |
| ---------------------- | --------- | ------------------------------------------------------------------ |
| `chat-backend`         | `runtime` | The API (default command) or a worker (`node dist/worker.js`)      |
| `chat-backend-migrate` | `migrate` | `prisma migrate deploy` once, then exits: a job before each deploy |

```bash
docker build -t chat-backend .
docker build -t chat-backend-migrate --target migrate .
```

The runtime image:

- **Base** `node:24-bookworm-slim`. Debian rather than Alpine: Node's official builds and
  sharp's prebuilt libvips target glibc.
- **Contents** are the compiled `dist/` (with source maps) and production dependencies only.
  Development packages that npm keeps as optional peers of production ones (the Prisma CLI and
  TypeScript, about 150 MB) are pruned (`scripts/prune-dev-optional.mjs`). No compilers, no
  package manager cache, no sources, no tests.
- **User** `node` (uid 1000), set numerically so Kubernetes can enforce `runAsNonRoot`. The
  code and `node_modules` belong to root and cannot be modified by the process; the only
  writable path is `/app/storage` (plus `/tmp` for uploads in progress).
- **`HEALTHCHECK`** calls `GET /health` on `PORT` (liveness, no dependencies). Workers answer it
  when `WORKER_HTTP_PORT` is set to the same port (3000, as in `docker-compose.yml`); without
  it, disable the check for workers (`--no-healthcheck`).
- **Signals**: `CMD` runs `node` directly, so `SIGTERM` reaches the application (no `npm`
  wrapper swallowing it).

The migrate image has the full dependency tree (the Prisma CLI is a development dependency)
and `openssl`, which Prisma's schema engine needs. It never serves traffic.

## Configuration

Every variable is validated at startup (`src/config/env.validation.ts`); the process refuses
to start on invalid values and names the offending variables, never their values. With
`NODE_ENV=production` it also refuses the example secrets of `.env.example`,
`TRUST_PROXY=true`, `LOG_FORMAT=pretty`, `MAIL_TRANSPORT=memory` and `PUSH_TRANSPORT=memory`,
and warns about API docs enabled, `MAIL_TRANSPORT=log`, `PUSH_TRANSPORT=log`, empty
`CORS_ORIGINS` and a missing `METRICS_TOKEN`. Provider settings are checked as a whole: a
service-account key that does not parse, a CAPTCHA provider without its secret, S3 without a
bucket or with only one of its two keys.

| Variable                      | Production value                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`                    | `production` (set in the image)                                                                                                                        |
| `DATABASE_URL`                | PostgreSQL 16+ with the `pg_trgm` extension available; add `?sslmode=require` across networks                                                          |
| `DATABASE_POOL_SIZE`          | Default 10. Instances × pool size (+ workers) must stay below `max_connections`; watch `chat_db_pool_connections{state="waiting"}`                     |
| `REDIS_URL`                   | Redis 7; one database for everything (cache, presence, rate limits, queues, Socket.IO adapter)                                                         |
| `JWT_ACCESS_SECRET`           | 64 random bytes: `node -e "console.log(require('crypto').randomBytes(64).toString('base64url'))"`                                                      |
| `MEDIA_URL_SECRET`            | Optional, separate secret for attachment URLs (derived from `JWT_ACCESS_SECRET` when unset)                                                            |
| `TRUST_PROXY`                 | Number of proxy hops in front of the API (usually `1`), or their addresses. Never `true`                                                               |
| `CORS_ORIGINS`                | The web client's origins, comma-separated                                                                                                              |
| `WEB_APP_URL`                 | The web client's base URL (links in emails)                                                                                                            |
| `MAIL_TRANSPORT`              | `smtp`, with `SMTP_URL` (`smtps://user:pass@host:465`) and `MAIL_FROM`                                                                                 |
| `PUSH_TRANSPORT`              | `fcm`, with `FCM_SERVICE_ACCOUNT`: the Firebase service-account JSON key, raw (one line) or base64 (docs/notifications.md)                             |
| `STORAGE_DRIVER`              | `s3` for several hosts: `S3_BUCKET`, `S3_REGION`, and for non-AWS services `S3_ENDPOINT` (+ `S3_FORCE_PATH_STYLE=true` for MinIO); keys or an IAM role |
| `STORAGE_LOCAL_DIR`           | With `STORAGE_DRIVER=local`: default `./storage` = `/app/storage`; mount a volume there (see Storage)                                                  |
| `MALWARE_SCANNER`             | `clamav`, with `CLAMAV_HOST` / `CLAMAV_PORT` (3310) of a clamd whose `StreamMaxLength` is at least `100M` (docs/attachments.md)                        |
| `CAPTCHA_PROVIDER`            | `turnstile` or `hcaptcha`, with `CAPTCHA_SECRET`; `CAPTCHA_AFTER_FAILURES` (default 5) (docs/auth.md)                                                  |
| `QUEUE_WORKERS_ENABLED`       | `false` on API instances when workers run as their own processes; `true` on workers                                                                    |
| `WORKER_HTTP_PORT`            | On workers: the port of their health and metrics endpoints (e.g. `3000`); unset = no HTTP server                                                       |
| `METRICS_TOKEN`               | A random token for Prometheus, on API instances and workers (docs/observability.md)                                                                    |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | An OTLP/HTTP collector (`http://otel-collector:4318`) to turn tracing on, with `OTEL_SERVICE_NAME` and a sampler (docs/observability.md)               |
| `SWAGGER_ENABLED`             | `false` unless the API description is meant to be public                                                                                               |
| `LOG_LEVEL`                   | `info`; logs are JSON on stdout                                                                                                                        |
| `NODE_OPTIONS`                | `--max-old-space-size=<about 75 % of the container memory limit, in MB>` (docs/load-testing.md, soak)                                                  |

Secrets come from the platform's secret store as environment variables; nothing is read from
files in the image, and no `.env` file is copied into it (`.dockerignore`).

## Rolling out a version

1. **CI** builds, tests and publishes both images (below).
2. **Migrate**: run `chat-backend-migrate` once with `DATABASE_URL` (a Kubernetes Job, an ECS
   one-off task, `docker run --rm`). It applies only pending migrations and is safe to re-run.
   Migrations are written to be compatible with the previous release (expand, migrate,
   contract; docs/database.md), and indexes on large tables are built with `CONCURRENTLY`
   (docs/performance.md), so the running version keeps working while they apply.
3. **API**: rolling update, a few instances at a time. An instance receives traffic once
   `GET /health/ready` answers 200.
4. **Workers**: rolling update. A stopping worker finishes the jobs it is running; jobs are
   retried elsewhere if it is killed (ADR-0006).

Rollback is the previous image tag. Migrations are not rolled back automatically: because each
one is compatible with the previous release, the old version runs on the new schema. The one
exception is a new enum value (docs/database.md, "Working with migrations"): a release older
than video support cannot read video messages once they exist.

### Probes

| Probe              | Endpoint                        | Meaning                                                                                                           |
| ------------------ | ------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Liveness           | `/health`                       | The process answers. Never checks dependencies, so an outage of PostgreSQL does not restart every instance        |
| Readiness, routing | `/health/ready`                 | `503` when PostgreSQL is down (take the instance out); `200 degraded` when only Redis is (keep serving, ADR-0004) |
| Startup            | `/health`                       | Boot takes a few seconds; allow 30 s before failing hard                                                          |
| Worker liveness    | `/health` on `WORKER_HTTP_PORT` | The worker process answers; it has no readiness (it takes no traffic)                                             |

```yaml
# Kubernetes container excerpt
securityContext:
  { runAsNonRoot: true, readOnlyRootFilesystem: true, allowPrivilegeEscalation: false }
livenessProbe: { httpGet: { path: /health, port: 3000 }, periodSeconds: 15, failureThreshold: 3 }
readinessProbe:
  { httpGet: { path: /health/ready, port: 3000 }, periodSeconds: 5, failureThreshold: 2 }
terminationGracePeriodSeconds: 30
# with readOnlyRootFilesystem, mount writable volumes at /app/storage and /tmp
```

### Graceful shutdown

On `SIGTERM` the API stops accepting connections, closes WebSocket connections (clients
reconnect to another instance and catch up through `/sync`, docs/sync.md), lets requests in
flight finish, stops in-process workers after their current jobs, and closes PostgreSQL and
Redis last (`lifecycle.e2e`). Measured with 1,000 open sockets under load: a clean exit in under
a second (docs/load-testing.md). Give it a grace period of 30 s anyway: a long upload or job
can take longer. Behind a load balancer, deregister the instance before or as the signal is
sent so no new connections arrive.

## Scaling and state

- **API instances are stateless.** Socket.IO events reach users on other instances through the
  Redis adapter (`SOCKET_IO_REDIS_ADAPTER=true`, the default). Clients connecting with the
  `websocket` transport need no sticky sessions; HTTP long-polling does (docs/realtime.md).
- **Workers** scale independently: BullMQ distributes jobs, and every worker process registers
  the maintenance schedules idempotently (one schedule, however many workers).
- **PostgreSQL** holds all durable state. Beyond a few dozen processes, put PgBouncer (transaction
  mode) in front.
- **Redis** holds nothing that cannot be rebuilt, except queued jobs (pending emails and pushes);
  enable AOF persistence to keep those across restarts (docs/redis.md). When it is down the API
  degrades (ADR-0004) instead of failing.

### Storage

- **`STORAGE_DRIVER=s3`** (recommended for several hosts): attachments and avatars go to a
  private bucket of any S3-compatible service (AWS S3, Cloudflare R2, MinIO, Backblaze B2). The
  API and the workers use it directly, so nothing has to be shared between hosts. Give the
  credentials `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on the bucket (copies use
  `GetObject` on the source and `PutObject` on the target). Keep the bucket private: downloads
  go through the API (signed URLs, security headers; docs/attachments.md). Enable versioning or
  replication for backups.
- **`STORAGE_DRIVER=local`** (default) writes under `/app/storage`. Every API instance **and
  every worker** (retention and account deletion remove files) must see the same directory: a
  single host with a shared volume, or a network file system (ReadWriteMany). Back the
  directory up together with the database: rows point to files.
- Switching drivers does not move existing files; copy the keys (`attachments/…`, `thumbnails/…`,
  `avatars/…`) to the new place first.

### Malware scanning

With `MALWARE_SCANNER=clamav`, run clamd next to the API (the official `clamav/clamav` image
runs `freshclam` for signature updates) and set `StreamMaxLength 100M` in its `clamd.conf`.
Uploads that are not images are refused with 503 while clamd is unreachable (fail closed), so
monitor it (`chat_malware_scans_total{outcome="unavailable"}`, docs/observability.md).

## Running the images locally

`docker-compose.yml` starts PostgreSQL and Redis for development (`npm run infra:up`). Its
`app` profile also builds the images, runs the migrations, then starts the API on
`127.0.0.1:3000` and a worker, all production-configured:

```bash
JWT_ACCESS_SECRET=$(node -e "console.log(require('crypto').randomBytes(64).toString('base64url'))") \
METRICS_TOKEN=local-metrics-token-0123 \
docker compose --profile app up -d --build
curl http://127.0.0.1:3000/health/ready
docker compose --profile app down        # add -v to delete the data
```

Compose also reads the project's `.env`; if that still holds the example `JWT_ACCESS_SECRET`,
the API refuses to start in production mode, by design. Mail and pushes go to the log
(`MAIL_TRANSPORT=log`, `PUSH_TRANSPORT=log`) unless their providers are configured; every
variable of the table above can be passed the same way. The worker serves its health check
and metrics on its own port 3000 (not published). The `s3` service is an S3 emulator for the
test suites; it is not used by the `app` profile unless `STORAGE_DRIVER=s3` and
`S3_ENDPOINT=http://s3:5000` are set.

### Smoke test

`npm run smoke` checks a running deployment from the outside: readiness, a protected route,
two new users signing in, a conversation, an image upload (sharp works in the image), a message
pushed over Socket.IO, the signed download (storage is writable) and `/metrics`.

```bash
API_URL=http://127.0.0.1:3000 DATABASE_URL=postgresql://chat:chat@127.0.0.1:5432/chat \
  METRICS_TOKEN=local-metrics-token-0123 npm run smoke
```

`DATABASE_URL` is used for one statement, marking the two `smoke…` users' emails as verified.
Point it at CI or staging, not at production.

## CI/CD

`.github/workflows/ci.yml`, on pull requests, pushes to `main` and version tags:

| Job       | What it does                                                                                                                                                                                 |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks`  | `npm ci`, typecheck, lint, format check, unit tests, build, `npm audit --audit-level=high`                                                                                                   |
| `tests`   | PostgreSQL 17, Redis 7.4 and an S3 emulator (moto) as service containers; all suites with coverage thresholds (`test:cov:all`); schema drift check (`db:drift`); coverage report as artifact |
| `docker`  | Builds both images (BuildKit, GitHub Actions cache), starts the Compose `app` profile, runs the smoke test, stops the stack and requires exit code 0 everywhere                              |
| `publish` | After the three above, on pushes only: pushes both images to GitHub Container Registry                                                                                                       |

Published tags: `ghcr.io/<owner>/<repo>` and `ghcr.io/<owner>/<repo>-migrate`, each as
`main` (branch), `<version>` (tag `v1.2.3` → `1.2.3`) and `sha-<commit>`. Deploy by the
`sha-` or version tag, never by `main`, so a rollout and its rollback are exact.

The workflow needs no secrets beyond the automatic `GITHUB_TOKEN` (`packages: write` for the
publish job only). Deployment to a specific platform is not part of it; the steps above are
what such a job runs. `.github/dependabot.yml` proposes weekly updates for npm packages and
actions; each one goes through the same pipeline. The base image is the floating
`node:24-bookworm-slim` tag, so every build picks up Debian and Node.js patch releases; pass
`--build-arg NODE_IMAGE=node:24-bookworm-slim@sha256:…` to pin a digest instead when builds must
be reproducible.

Locally, `npm run verify` runs what `checks` and `tests` run (without coverage), and Husky runs
lint-staged before each commit and the type check and unit tests before each push.

## What was verified where

The development sandbox has no access to Docker Hub or to GitHub runners, so:

- **Run here, for real:** both images built from this Dockerfile, on a stand-in base image made
  of the official Node.js 24 binary and npm (same layout as `node:24-bookworm-slim`, but the
  host's glibc); migrations applied by the migrate image to an empty database; API and worker
  containers passing the smoke test, both reported healthy by the image's `HEALTHCHECK` (the
  worker through `WORKER_HTTP_PORT`), the worker sending the queued emails and serving its
  metrics behind the token, no error lines in either log, `docker stop` ending both with exit
  code 0. The same with `STORAGE_DRIVER=s3` against an S3 emulator (files landed in the bucket),
  and again with a read-only root file system, `/tmp` as tmpfs, every capability dropped and
  `no-new-privileges`. The Compose `app` profile was run as written (with the host ports moved),
  with stand-in PostgreSQL and Redis images built from the host's binaries.
- **Checked statically:** the workflow with actionlint (including shellcheck on its scripts), the
  Dockerfile with hadolint, the Compose file with `docker compose config`.
- **Not run here:** pulling the real base images, the GitHub-hosted runners, the Actions cache
  and the publish to GitHub Container Registry. The first CI run on GitHub is their test.
