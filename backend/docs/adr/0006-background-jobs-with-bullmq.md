# ADR-0006: Background jobs with BullMQ, used directly

- Status: Accepted
- Date: 2026-10-01
- Phase: 11

## Context

Some work must not run inside a request, and must survive a crash:

- sending emails;
- generating thumbnails;
- leaving groups when an account is deleted;
- deleting files after their rows are gone;
- recurring cleanups: disappearing messages, unsent uploads, expired auth records;
- (later) notifications and scheduled messages.

Until Phase 11 these ran in-process with `setImmediate`. A crash or deploy at the wrong moment
lost them, and a failure was never retried.

Redis is already a dependency (ADR-0004), so a Redis-backed queue adds no new infrastructure.
Kafka, RabbitMQ or SQS would add an operational dependency without a requirement that needs them.

## Decision

**BullMQ, used directly rather than through `@nestjs/bullmq`.** The extra control matters here:

- Producers and workers use different Redis connection settings. Producers fail fast: a request
  must not wait on an outage. Workers block and wait, as BullMQ requires.
- Whether workers run is decided per process (`QUEUE_WORKERS_ENABLED`), without conditional
  module wiring.
- Lifecycle is explicit and bounded. BullMQ does not close connections it was given, and
  `Queue.close()` waits for Redis forever during an outage. Both are handled and tested.
- BullMQ also waits for a connection before any command. Registering the recurring jobs at
  startup therefore cannot be awaited: with Redis down at boot the API would never listen (found
  in phase 19). They are registered in the background and on every reconnect, workers retry
  every 2 s instead of 15 s after an outage, and disconnected workers are force-closed at
  shutdown.

**One typed job map** (`src/jobs/jobs.types.ts`) lists every queue, job name and payload. Payloads
carry ids, not snapshots, so a retry acts on current data. Handlers register in their own module
(`JobHandlers.register`), so producers and consumers never import each other.

| Queue           | Jobs                                                           | Attempts / backoff  | Kept                              |
| --------------- | -------------------------------------------------------------- | ------------------- | --------------------------------- |
| `email`         | `send`                                                         | 5, exponential 10 s | removed on success; failures 24 h |
| `media`         | `thumbnail`                                                    | 3, exponential 5 s  | last 1000; failures 7 days        |
| `notifications` | `message`, `members-added`, `reaction`                         | 5, exponential 5 s  | last 1000; failures 7 days        |
| `push`          | `deliver` (one per recipient; retries only the failed devices) | 5, exponential 5 s  | last 1000; failures 24 h          |
| `scheduled`     | `send`                                                         | 5, exponential 5 s  | last 1000; failures 7 days        |
| `maintenance`   | `leave-groups`, `delete-files`, `purge-*` (scheduled)          | 5, exponential 30 s | last 200; failures 7 days         |
| `dead-letter`   | copies of jobs that failed their last attempt                  | —                   | 30 days                           |

- **Deterministic job ids** deduplicate work: `thumbnail-<attachmentId>`,
  `leave-groups-<userId>`, and `push-<type>-<messageId>-<userId>` for pushes.
- **Recurring jobs** are BullMQ job schedulers, upserted idempotently by every worker process.
  They run once per interval for the whole cluster, not once per instance.
- **Dead letters** record the queue, job, error and attempts. The payloads of sensitive queues
  are omitted: email bodies contain one-time links (tested).
- **Fallback:** when Redis is unreachable, `JobQueues.add` returns `false` within a bounded time
  instead of throwing or waiting, and the caller does the work in-process. Behaviour is then the
  same as before queues existed: done, but not retried.
- **Processes:**
  - `dist/main.js` serves HTTP and WebSocket traffic, and runs workers when
    `QUEUE_WORKERS_ENABLED=true` (the default, fine for one instance);
  - `dist/worker.js` runs only workers, so jobs scale separately from the API.
  - Realtime events raised by a job in a worker process reach clients through
    `@socket.io/redis-emitter`, on the same channels the API instances' adapters listen on.
    This is tested with a worker context and an API socket, and was smoke-tested with two real
    processes.

## Consequences

- Delivery is **at least once**. Handlers are written to be idempotent:
  - a thumbnail is set only if missing;
  - leaving groups skips groups already left;
  - deleting a missing file is a no-op;
  - purges delete what is still expired.
- A worker killed mid-job leaves the job locked until BullMQ's stall detection releases it
  (30 s by default). It is then retried.
- Email job payloads, which contain one-time links, sit in Redis until they are sent. Redis must
  be private (network and `AUTH`), as it already must be for sessions and rate limits. Successful
  email jobs are removed immediately, and failed ones within 24 hours.
