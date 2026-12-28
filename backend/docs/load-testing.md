# Load testing

Throughput, latency under concurrency, WebSocket fan-out and steady-state behaviour of the
production build, measured on the seeded dataset of `docs/performance.md`. The scripts are in
`perf/load/`; every number below comes from a run of them.

## Setup

- **Machine:** one VM with **2 vCPUs** and 7 GB RAM. The API (one Node.js process),
  PostgreSQL 16, Redis 7 **and the load generator** all run on it and talk over loopback. The
  API's JavaScript runs on one thread, so ~100 % API CPU is its ceiling; "machine" is the whole
  VM.
- **Build:** `npm run build`, `NODE_ENV=production`, JSON logs at `warn`,
  `RATE_LIMIT_ENABLED=false` (the synthetic users would otherwise be throttled, which is the
  limits doing their job, not what is measured), BullMQ workers in the API process unless
  stated otherwise. The database pool had 10 connections in every run (see the pool section).
- **Data:** 20,000 users, 21,000 conversations, 815,000+ messages (`npm run perf:seed`).
- **HTTP** (`perf/load/http.mjs`, autocannon): 200 signed-in users chosen at random per request,
  50 keep-alive connections, 30 s per scenario.
- **WebSocket** (`perf/load/sockets.mjs`, socket.io-client): the members of the 5 largest groups
  (1,000 users, one socket each, ~200 members per group) connected at once; senders send into
  their groups over the socket, wait for the acknowledgement, then pause. Every connected member
  must receive every message of their group: deliveries are counted and timed end to end
  (send → `message.created` on the recipient).

## HTTP results

| Scenario | What each request does                              | Req/s | p50 ms | p90 ms | p99 ms | Errors | API CPU | Machine |
| -------- | --------------------------------------------------- | ----: | -----: | -----: | -----: | -----: | ------: | ------: |
| read     | `GET /conversations/:id/messages?limit=50` (≈29 KB) |   281 |    171 |    213 |    296 |      0 |    81 % |    79 % |
| list     | `GET /conversations?limit=20`                       |   311 |    155 |    198 |    238 |      0 |    76 % |    81 % |
| send     | `POST …/messages` into a random direct conversation |   141 |    349 |    392 |    441 |      0 |    80 % |    82 % |
| hot      | `POST …/messages`, every sender into **one** group  |   116 |    419 |    508 |    610 |      0 |    82 % |    81 % |
| mixed    | 60 % read, 15 % list, 15 % send, 10 % mark read     |   235 |    165 |    450 |    520 |      0 |    80 % |    79 % |
| login    | `POST /auth/login` (Argon2id, 10 connections)       |    39 |    251 |    275 |    308 |      0 |   184 % |    98 % |

Latencies are high because 50 connections queue behind one saturated core: at 50 connections a
request waits for ~49 others. At lower concurrency they drop accordingly (see the soak below:
20 connections, p50 62 ms). Single-request costs, without queueing, are in
`docs/performance.md` (most reads 5–12 ms, a send ~24 ms).

- **login** is deliberately bounded: Argon2id at 19 MiB runs at most two at a time per process
  (two libuv threads, hence 184 % CPU), about 40 sign-ins per second per instance.
- **hot** shows the cost of the per-conversation row lock: sends to one group are serialised
  (that is what gives a gap-free order), 116 messages per second into a single conversation,
  about 20 % below sends spread across conversations. A real group does not come near this.

## WebSocket fan-out

1,000 sockets connected in 1.5–1.8 s (connect p50 ~45 ms, p99 ~130 ms).

| Run                    | Senders × rate | Msg/s | Deliveries/s | Lost | Ack p50 / p99 ms | Delivery p50 / p95 / p99 ms | API CPU | Machine |
| ---------------------- | -------------- | ----: | -----------: | ---: | ---------------: | --------------------------: | ------: | ------: |
| moderate               | 50 × 1 per 2 s |  24.9 |        4,985 |    0 |         9.8 / 44 |              14.8 / 31 / 57 |    33 % |    34 % |
| heavy                  | 100 × 1 per s  |  69.7 |       13,940 |    0 |        402 / 988 |           428 / 752 / 1,011 |    83 % |    89 % |
| heavy, separate worker | 100 × 1 per s  |  72.0 |       14,402 |    0 |      302 / 1,248 |           329 / 768 / 1,271 |    58 % |    86 % |

- **No message was ever lost**: across all runs, every expected delivery (up to 432,000 per
  run) arrived, and every acknowledged send was persisted before it was pushed.
- At ~5,000 deliveries per second the API uses a third of a core, with p99 delivery under
  60 ms. It saturates around 14,000 deliveries per second on this machine, where the 1,000
  client sockets of the load generator compete for the same two vCPUs.
- Moving BullMQ workers to their own process (`QUEUE_WORKERS_ENABLED=false` on the API,
  `npm run start:worker`) takes notification work off the API's event loop (API CPU 83 → 58 %,
  ack p50 402 → 302 ms). On two vCPUs the gain is small because both processes share them; on
  separate machines or more cores it is the first scaling step.

## Soak

A fresh API process under `mixed` load with 20 connections for 270 s: **260 req/s, 70,244
requests, 0 errors**, p50 62 ms, p99 202 ms, max 441 ms. Resident memory went from 255 MB idle
to ~680 MB within the first minute and then stayed flat (680–690 MB for the remaining 3.5
minutes): heap growth to a working size, not a leak. In containers, cap the heap explicitly
(`NODE_OPTIONS=--max-old-space-size=…`, about 75 % of the container limit).

## Bottlenecks found and fixed in this phase

| Change                                                                                                                                                                                                                                                 | Measured effect                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JWT secret as a `KeyObject`: jsonwebtoken called `createPublicKey()` on the string secret on every verify, which throws for a shared secret before falling back                                                                                        | read 179 → 189 req/s (profile: 2–3 % of CPU gone)                                                                                                                                                                                                                                                                           |
| Prisma `relationJoins`: relations loaded in one SQL statement (`LATERAL` + JSON) instead of one query per relation (8 → 2 statements per message page)                                                                                                 | read 189 → 268 req/s; single requests 12 → 8 ms (message page), 44 → 37 ms (sync changes)                                                                                                                                                                                                                                   |
| Message notification job: presence checked first, only members who will be notified are processed further; no longer loads every member's email                                                                                                        | send 111 → 141, hot 89 → 116, mixed 206 → 235 req/s; worker CPU for the heavy run 26 → 9 s                                                                                                                                                                                                                                  |
| **Crash under load at shutdown**: PostgreSQL and Redis were closed in `onModuleDestroy`, which Nest runs before it stops the HTTP server and the gateway; 1,000 socket disconnects then hit a closed pool and an unhandled rejection ended the process | Connections now close in `onApplicationShutdown` (after the server and the gateway); presence skips per-socket writes while closing; socket handlers never reject; unhandled rejections are logged instead of ending the process. SIGTERM with 1,000 sockets and 100 msg/s: clean exit in 0.9 s. Covered by `lifecycle.e2e` |

**Pool size, and a bug found on the way.** `DATABASE_POOL_SIZE` was validated but never handed
to the driver: every process used node-postgres' default of 10, whatever the setting (so the
runs above all had 10). Phase 21 creates the pool explicitly with the configured size (an
integration test checks that 3 means 3, with the rest queued) and exports its state as metrics.
Measured afterwards, `mixed` load with 50 connections (a later VM, so absolute numbers are a
little lower than the table above):

| Pool size |   Req/s |  p50 ms |  p99 ms |
| --------: | ------: | ------: | ------: |
|         5 |     214 |     182 |     618 |
|        10 |     212 |     182 |     615 |
|        20 | 220–226 | 174–178 | 571–595 |

Within noise: one API process is CPU-bound long before the pool is a constraint, so the default
stays at 10. Size it from `chat_db_pool_connections{state="waiting"}` (docs/observability.md)
rather than guessing.

## Where the remaining time goes

CPU profiles under load (`node --cpu-prof`): about a quarter of the samples are idle waiting on
I/O, ~17 % are socket writes (`writev`: HTTP responses, PostgreSQL and Redis commands over
loopback, expensive on this VM), ~13 % is the Prisma client, then Express, pg protocol
parsing and Nest. Application code itself is not a hot spot. The next gains come from more
processes, not from micro-optimisation.

## Scaling

- **More API instances**: the API is stateless; Socket.IO events cross instances through the
  Redis adapter (tested in `realtime-cluster.e2e`). Clients that connect with
  `transports: ['websocket']` (as `docs/realtime.md` recommends) need no sticky sessions; the
  long-polling fallback does, because its requests must reach the instance holding the session.
- **Separate worker processes** for BullMQ, sized independently.
- **PostgreSQL connections**: instances × `DATABASE_POOL_SIZE` (+ workers) must stay below
  `max_connections`; use PgBouncer in transaction mode beyond a few dozen instances.
- **Hot conversations** are bounded by the row lock (~116 messages/s each here); that is far
  above human chat rates, and other conversations are unaffected.

## Reproducing

```bash
PERF_DATABASE_URL=postgresql://chat:chat@localhost:5432/chat_perf npm run perf:seed
npm run build
DATABASE_URL=postgresql://chat:chat@localhost:5432/chat_perf RATE_LIMIT_ENABLED=false \
  NODE_ENV=production PORT=3100 LOG_LEVEL=warn node dist/main.js &

export API_URL=http://127.0.0.1:3100 API_PID=$!
for s in read list send hot mixed; do node perf/load/http.mjs --scenario $s --connections 50 --duration 30; done
node perf/load/http.mjs --scenario login --connections 10 --duration 15
node perf/load/sockets.mjs --groups 5 --users 1000 --senders 50 --interval 2000 --duration 30
node perf/load/sockets.mjs --groups 5 --users 1000 --senders 100 --interval 1000 --duration 30
```

Each script prints a JSON summary (`--json file` to save it), including the API's CPU and peak
memory and the machine's overall CPU.
