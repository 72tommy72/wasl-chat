# Observability

Four signals: structured **logs** for what happened, **metrics** for how much and how fast,
**traces** for where the time of one request went, and **health checks** for whether to route
traffic. Unexpected errors also go through an **error reporter** port, ready for an error
tracker.

## Logs

pino, one JSON object per line on stdout (`LOG_FORMAT=json`; `pretty` is for development and
refused in production). Levels: `LOG_LEVEL`, default `info`.

| Field                            | Meaning                                                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `level`, `time`, `msg`           | String level (`"warn"`), ISO timestamp, message                                                           |
| `service`, `pid`, `hostname`     | `chat-backend`, process and host: which instance wrote it                                                 |
| `context`                        | The class that logged (`RealtimeGateway`, `JobWorkers`, …)                                                |
| `req.id`                         | Request id, also in the `x-request-id` response header and error bodies                                   |
| `req.method`, `req.url`          | Path only: query strings can carry tokens and are dropped                                                 |
| `route`, `userId`                | Route pattern (`/api/v1/conversations/:conversationId`) and the caller                                    |
| `res.statusCode`, `responseTime` | Status and duration in ms                                                                                 |
| `err`                            | `type`, `message`, `stack` of an error (internal; never sent to clients)                                  |
| `event`                          | Machine-readable name of a business event (`login`, `account_deactivated`, `scheduled_message_failed`, …) |

- One line per HTTP request: `info` for 2xx/3xx, `warn` for 4xx, `error` for 5xx. Health checks
  and metric scrapes are not logged.
- An upstream `x-request-id` is kept when it is a short, safe token (letters, digits, `._:-`, up
  to 128 characters); anything else is replaced, so headers cannot inject into logs.
- **Never logged**: passwords, tokens (access, refresh, one-time, media signatures), message
  content, email bodies, file contents, request bodies and headers. Keys such as `password`,
  `token`, `secret`, `authorization` are additionally redacted wherever they appear in a log
  object (`REDACTED_KEYS`), as a safety net.
- Unexpected errors are logged once, at `error`, where they happen; expected ones (validation,
  404, 403, rate limits) are not errors and are not logged as such.

## Metrics

`GET /metrics` serves Prometheus text format. It is outside the API prefix, like the health
checks, and needs `Authorization: Bearer <METRICS_TOKEN>` (at least 16 characters). Without
`METRICS_TOKEN` the route answers 404, and production startup logs a warning.

```yaml
# prometheus.yml
scrape_configs:
  - job_name: chat-backend
    metrics_path: /metrics
    authorization: { type: Bearer, credentials_file: /etc/prometheus/chat-metrics-token }
    static_configs: [{ targets: ['api-1:3000', 'api-2:3000'] }]
```

Label values are bounded sets only (route patterns, event names, queue names, outcomes), never
ids, user input or raw URLs, so the number of series does not grow with traffic (tested:
`metrics.e2e`).

| Metric                               | Type      | Labels                      | Meaning                                                                                                  |
| ------------------------------------ | --------- | --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `chat_http_requests_total`           | counter   | `method`, `route`, `status` | Requests; `route="unmatched"` for URLs no route matches                                                  |
| `chat_http_request_duration_seconds` | histogram | `method`, `route`           | First byte received to response finished                                                                 |
| `chat_ws_connections`                | gauge     |                             | Sockets open on this instance                                                                            |
| `chat_ws_events_total`               | counter   | `event`, `outcome`          | Client events: `ok`, `rejected` (validation, auth, limits), `error`                                      |
| `chat_ws_event_duration_seconds`     | histogram | `event`                     | Client event to acknowledgement                                                                          |
| `chat_realtime_pushes_total`         | counter   | `event`                     | Server events pushed, per recipient user                                                                 |
| `chat_messages_created_total`        | counter   |                             | Messages persisted, by any path                                                                          |
| `chat_auth_logins_total`             | counter   | `outcome`                   | `success`, `invalid_credentials`, `rate_limited`, `captcha_required`, `unverified`, `suspended`, `error` |
| `chat_rate_limited_total`            | counter   | `rule`                      | Requests and events refused by a limit                                                                   |
| `chat_jobs_total`                    | counter   | `queue`, `outcome`          | Jobs processed here: `completed`, `failed` (each attempt)                                                |
| `chat_job_duration_seconds`          | histogram | `queue`                     | Job processing time                                                                                      |
| `chat_push_deliveries_total`         | counter   | `outcome`                   | Device pushes: `delivered`, `invalid-token`, `retry`, `failed`                                           |
| `chat_malware_scans_total`           | counter   | `outcome`                   | Uploads scanned: `clean`, `infected`, `unavailable`                                                      |
| `chat_queue_jobs`                    | gauge     | `queue`, `state`            | `waiting`, `active`, `delayed`, `failed` jobs, read from Redis at scrape time                            |
| `chat_db_pool_connections`           | gauge     | `state`                     | Pool of this process: `total`, `idle`, `waiting`, `max`                                                  |
| `chat_redis_up`                      | gauge     |                             | 1 while the main Redis connection is ready                                                               |
| `chat_errors_total`                  | counter   | `source`                    | Unexpected errors: `http`, `websocket`, `job`, `event`, `process`                                        |
| `process_*`, `nodejs_*`              | various   |                             | prom-client defaults: CPU, memory, heap, GC, event loop lag, handles                                     |

Scrapes stay fast during an outage: dependency gauges read in-memory state, and queue counts are
skipped while Redis is down and bounded by a 1 s timeout otherwise.

**Worker processes** (`npm run start:worker`) serve a small HTTP side when `WORKER_HTTP_PORT`
is set (3000 in `docker-compose.yml`): `GET /health` for liveness probes and the image's
`HEALTHCHECK`, and `GET /metrics` behind the same `METRICS_TOKEN` (404 without one). It
exposes the job counters and durations, push and scan outcomes, and the process defaults of
that worker. Nothing else is served (404; other methods 405). Scrape it like the API:

```yaml
- job_name: chat-worker
  authorization: { type: Bearer, credentials_file: /etc/prometheus/chat-metrics-token }
  static_configs: [{ targets: ['worker-1:3000'] }]
```

### Suggested alerts

| Alert                   | Expression (PromQL)                                                                                                   | Why                                  |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Server errors           | `sum(rate(chat_http_requests_total{status=~"5.."}[5m])) / sum(rate(chat_http_requests_total[5m])) > 0.01`             | More than 1 % of requests fail       |
| Slow API                | `histogram_quantile(0.99, sum by (le) (rate(chat_http_request_duration_seconds_bucket{route!="unmatched"}[5m]))) > 1` | p99 above 1 s                        |
| Unexpected errors       | `sum by (source) (increase(chat_errors_total[10m])) > 0`                                                              | Something threw that should not have |
| Event loop blocked      | `max(nodejs_eventloop_lag_p99_seconds) > 0.2`                                                                         | CPU-bound or a blocking call         |
| Database pool exhausted | `max_over_time(chat_db_pool_connections{state="waiting"}[5m]) > 0` for 10 m                                           | Queries queue for connections        |
| Redis down              | `min(chat_redis_up) == 0` for 2 m                                                                                     | Degraded mode (ADR-0004)             |
| Jobs piling up          | `sum by (queue) (chat_queue_jobs{state="waiting"}) > 1000` for 10 m                                                   | Workers too few or stuck             |
| Jobs failing for good   | `increase(chat_queue_jobs{queue="dead-letter",state="waiting"}[1h]) > 0`                                              | Something needs a manual look        |
| Credential stuffing     | `sum(rate(chat_auth_logins_total{outcome="invalid_credentials"}[5m])) > 5`                                            | Many failed sign-ins                 |
| Push credentials broken | `sum(increase(chat_push_deliveries_total{outcome="failed"}[15m])) > 0`                                                | FCM refuses pushes (configuration)   |
| Malware scanner down    | `sum(increase(chat_malware_scans_total{outcome="unavailable"}[5m])) > 0`                                              | Non-image uploads are being refused  |
| Malware found           | `sum(increase(chat_malware_scans_total{outcome="infected"}[1h])) > 0`                                                 | Someone uploads infected files       |

## Health checks

`/health` (liveness), `/health/db`, `/health/redis` and `/health/ready` (readiness: `503` when
PostgreSQL is down, `200 degraded` when only Redis is). Policy and reasoning: ADR-0004.

## Error reporting

`ErrorReporter` (`src/observability/error-reporter.ts`) receives every unexpected error with a
context of ids, never payloads:

| Source      | When                                                     | Context                        |
| ----------- | -------------------------------------------------------- | ------------------------------ |
| `http`      | A request ends in 500                                    | `requestId`, `route`, `userId` |
| `websocket` | A client event handler fails unexpectedly                | `event`, `userId`              |
| `job`       | A job fails its last attempt (moved to the dead letters) | `queue`, `job`                 |
| `event`     | A domain event subscriber throws                         | `event`                        |
| `process`   | A promise rejection nobody handled                       | —                              |

The default implementation counts them (`chat_errors_total`). To send them to an error tracker,
implement the port and register it in `ObservabilityModule`:

```ts
import * as Sentry from '@sentry/node';

@Injectable()
export class SentryErrorReporter extends ErrorReporter {
  constructor(private readonly metrics: MetricsService) {
    super();
  }

  report(error: unknown, context: ErrorContext): void {
    this.metrics.errors.inc({ source: context.source });
    Sentry.captureException(error, { tags: { source: context.source }, extra: context });
  }
}

// observability.module.ts
{ provide: ErrorReporter, useClass: SentryErrorReporter }
```

Unhandled promise rejections are logged and reported instead of ending the process (one failed
operation should not drop every socket of the instance); synchronous uncaught exceptions still
end it.

## Tracing

OpenTelemetry, exported over **OTLP/HTTP** to any collector (OpenTelemetry Collector, Grafana
Tempo, Jaeger, Honeycomb, Datadog…). **Off by default**: it starts only when
`OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set and
`OTEL_SDK_DISABLED` is not `true`. The standard `OTEL_*` variables apply: headers (API keys),
timeout, sampler (`OTEL_TRACES_SAMPLER=parentbased_traceidratio`, `OTEL_TRACES_SAMPLER_ARG=0.1`
for 10 %), batch delay. `OTEL_SERVICE_NAME` defaults to `chat-backend`; the compose file names the
two processes `chat-api` and `chat-worker`. Tracing starts before the configuration module, so
it reads `OTEL_*` keys from `.env` itself in development (only those keys; variables set in the
environment win).

`src/tracing.ts` is imported first by `main.ts` and `worker.ts`, before what it instruments:

| Spans               | From                                                  | Content                                                          |
| ------------------- | ----------------------------------------------------- | ---------------------------------------------------------------- |
| `GET /api/v1/…/:id` | incoming HTTP requests (server spans)                 | method, route pattern (`http.route`), status, path without query |
| outgoing HTTP       | FCM, Google OAuth and CAPTCHA (`fetch`), S3 (AWS SDK) | method, URL without query, status                                |
| `pg.query`          | PostgreSQL (driver `pg`, under Prisma)                | parameterised SQL **without values**                             |
| Redis commands      | ioredis (cache, limits, queues)                       | command name **without arguments**                               |

- Database and Redis spans are children of the request span, so a slow request shows which
  query or command took the time.
- `chat.request_id` is set on every request span: it is the `req.id` of the log line and the
  `x-request-id` header, so traces and logs join both ways.
- Server spans are named after the **route pattern**, never the URL (patterns hold no ids);
  unmatched URLs keep the bare method (`GET`), so an attacker cannot create span names.
- **Not traced:** `/health*` and `/metrics` (probed constantly); query strings (signed media URLs
  carry their signature there); headers, bodies, SQL values, Redis arguments, message content.
- Nest and Express have no instrumentation: the Express one produces no spans under Nest 12, and
  the Nest one does not support Nest 12 yet. Request spans plus their database and Redis children
  cover where the time goes.
- Pending spans are flushed on shutdown (`TracingShutdown`, after the HTTP server closed).
- Checked on a real run (API with a collector stub, the smoke test as traffic): request, query
  and command spans arrived with request ids, and nothing matched tokens, signatures or message
  text. Tests: `delivery-channels.int` (start conditions, export, flush, route naming).
- Metrics and logs keep their own pipelines (Prometheus, stdout); the SDK exports traces only.
