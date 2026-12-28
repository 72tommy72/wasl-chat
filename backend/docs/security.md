# Security

This document is the threat model of the chat backend, the controls that answer each threat, the
tests that prove them, and the risks that are knowingly accepted. Feature documents
(`docs/auth.md`, `docs/realtime.md`, `docs/attachments.md`, …) hold the details; this one is the
map.

## Assets

| Asset                                       | Why it matters                                              |
| ------------------------------------------- | ----------------------------------------------------------- |
| Message content and attachments             | Private conversations; the core of the product              |
| Accounts and sessions                       | Taking one over means reading and sending as that person    |
| Metadata: who talks to whom, when, presence | Reveals relationships and habits even without content       |
| Email addresses                             | Personal data; enumeration enables phishing and stuffing    |
| Availability                                | A chat that is down, or floods users with events, is broken |

## Actors and trust boundaries

- **Anonymous internet client.** Reaches the public routes only: registration, login, password
  reset, health, avatar images and signed attachment URLs.
- **Authenticated user acting maliciously.** Holds a valid account and tries to read or change
  what is not theirs: other conversations, other people's messages, server-owned fields, or to
  flood other users.
- **Holder of a stolen token or device.** Has a valid refresh or access token of someone else.
- **Operator mistakes.** Unsafe configuration in production (example secrets, trusting every
  proxy hop, API docs enabled).

The server trusts nothing the client says about identity, roles, permissions, ids of other
resources, timestamps or file types. Membership, roles and blocks are read from PostgreSQL (or a
generation-guarded cache of it) for every operation.

## Threats and controls

### Account takeover

| Threat                     | Control                                                                                                                                                                                                                                                     | Tests                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Password guessing          | Argon2id (OWASP parameters); failure-based limits per (account, IP) and per account; the owner is not locked out by a single attacking IP; CAPTCHA step-up after 5 failures (Turnstile or hCaptcha), which also lets the owner through a distributed attack | `auth.e2e`, `rate-limit.e2e`, `abuse-protection.e2e`, `security-providers.int` |
| Stolen refresh token       | Opaque, 256-bit, stored as SHA-256; rotated on every use; reuse after the 10 s grace period revokes the whole session                                                                                                                                       | `auth-tokens.int`, `auth.e2e`                                                  |
| Stolen access token        | 15-minute lifetime; the session is re-checked on every request and every socket event, so logout, password change and suspension take effect immediately; sockets close when the token expires                                                              | `auth.e2e`, `realtime.e2e` (“re-checks the session on every event”)            |
| Forged JWT                 | HS256 pinned on verify, issuer and audience checked; `alg: none`, foreign keys and garbage signatures refused                                                                                                                                               | `security.e2e` (tokens)                                                        |
| Token leakage through URLs | Tokens only in `Authorization` or the Socket.IO `auth` payload; query-string tokens refused for sockets; signed media URLs carry an HMAC, not a token                                                                                                       | `realtime.e2e` (handshake)                                                     |
| Account enumeration        | Identical responses for login (unknown vs wrong password), registration, resend and forgot-password; mail sent in the background so timing does not depend on the outcome; "account exists" mail throttled to 1 per hour                                    | `auth.e2e`, `security.e2e`                                                     |
| Too many sessions          | At most 20 per user; the least recently used one is revoked                                                                                                                                                                                                 | `multi-device.e2e`                                                             |

### Broken access control

| Threat                              | Control                                                                                                                                                                                                  | Tests                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Reading other conversations (IDOR)  | Every conversation route goes through `requireMember`; non-members get `404 CONVERSATION_NOT_FOUND`, not 403, so existence is not revealed                                                               | `conversations.e2e`, `messages.e2e`                  |
| Acting beyond one's role            | Group roles checked server-side under the conversation lock; moderators delete only messages of lower-ranked members (or of people who left)                                                             | `conversations.e2e`, `messages.e2e`                  |
| Mass assignment                     | Global validation with `whitelist` + `forbidNonWhitelisted`: `role`, `status`, `email`, `senderId`, `seq` and any other unknown field answer 422                                                         | `security.e2e`, `users.e2e`                          |
| Messaging someone who blocked you   | `PostingPolicy` on every write visible to the peer: messages, reactions, pins, uploads, typing; receipts and read times are hidden between users with a block, also in groups                            | `users.e2e`, `receipts.e2e`, `advanced-messages.e2e` |
| Attachments of others               | Unsent uploads are private to the uploader; sent ones to members; downloads need an HMAC-signed, expiring URL bound to the exact path; attachments of expired disappearing messages are no longer served | `attachments.e2e`                                    |
| Acting after suspension or deletion | Sessions revoked at once; scheduled messages of an inactive sender are never sent; deactivation erases profile, blocks and scheduled drafts                                                              | `users.e2e`, `advanced-messages.e2e`                 |

### Privacy and metadata

- Online status and last seen are visible to **contacts only** (a shared conversation and no
  block either way). Search results never include last seen. Tests: `users.e2e`, `search.e2e`,
  `presence.e2e`.
- Logs never contain passwords, tokens, message content, file contents or email bodies in
  production. Rate-limit keys contain hashed subjects only (`rate-limit.e2e`, “stores hashed
  subjects only”). The manual smoke tests of the production build (API and worker processes) also
  checked the logs for tokens and message content; that check is not automated yet.
- Images are re-encoded, which strips EXIF (GPS position, camera serial) and GIF extensions
  (`attachments.e2e`).
- Push notifications carry ids only; message text, names and files never reach Google or Apple
  (`fcm-push.int`, which inspects the payloads). iOS shows a generic alert until the app
  replaces it on the device.
- In production, the log mail transport logs neither the recipient nor the body, and SMTP
  failures have email addresses removed before they are logged (`delivery-channels.int`).
- Trace spans hold route patterns and paths without query strings (signed media URLs carry their
  signature there), SQL without values and Redis command names without arguments; no headers or
  bodies (checked on a real traced run, docs/observability.md).
- "Delete for me" and "clear chat" hide messages for one user everywhere, including search,
  pins, previews and sync (`personal-state.e2e`). Read receipts can be turned off; in direct
  conversations that is symmetric (`personal-state.e2e`).

### Malicious input

| Threat                             | Control                                                                                                                                                                                                                                                                                                                       | Tests                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| SQL injection                      | Prisma with parameters everywhere; the raw queries use tagged templates; LIKE patterns are escaped                                                                                                                                                                                                                            | `security.e2e`, `search.e2e`                                                     |
| Prototype pollution                | `__proto__`, `constructor` and `prototype` keys are refused at any depth (422), on top of class-transformer dropping them                                                                                                                                                                                                     | `security.e2e`, `validation.pipe.spec`                                           |
| Parameter pollution                | Repeated or bracketed query parameters fail validation (4xx), never reach a query as arrays                                                                                                                                                                                                                                   | `security.e2e`                                                                   |
| NUL characters                     | Refused everywhere before validation (PostgreSQL cannot store them; they used to cause 500s)                                                                                                                                                                                                                                  | `validation.pipe.spec`, `messages.e2e`                                           |
| Spoofed names                      | Display names, titles and descriptions refuse control characters and bidirectional overrides/isolates ("Trojan Source"-style spoofing)                                                                                                                                                                                        | `safe-text.spec`                                                                 |
| Oversized bodies                   | JSON bodies ≤ 100 KB (413); socket messages ≤ 100 KB; multipart limited per route, one file part only                                                                                                                                                                                                                         | `security.e2e`, `attachments.e2e`                                                |
| Malicious files                    | Type from magic bytes with an allowlist (no SVG, no HTML); media containers parsed for real tracks; images re-encoded; 40-megapixel limit over all frames (decompression bombs); ClamAV scan of every non-image upload, failing closed; downloads with `nosniff`, a sandboxing CSP and `attachment` disposition for non-media | `attachments.e2e`, `media.e2e`, `abuse-protection.e2e`, `security-providers.int` |
| Path traversal                     | Storage keys are server-generated; the local driver refuses any path outside its root; route ids are UUIDs                                                                                                                                                                                                                    | `attachments.e2e`, `security.e2e`, `local-storage.service.spec`                  |
| Upload temp files filling the disk | Deleted when the request ends however it ends, plus a sweeper for crash leftovers                                                                                                                                                                                                                                             | `attachments.e2e`                                                                |
| Storage exhaustion                 | Per-user quota (`STORAGE_QUOTA_BYTES`, default 2 GiB) on uploads and forwards                                                                                                                                                                                                                                                 | `attachments.e2e`                                                                |

### Denial of service and abuse

Every write that fans out to other users is rate limited per user, on HTTP and WebSocket alike,
with shared rule names so switching transport does not double a budget.

| Area                          | Limit                                                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Messages: send / forward      | 30 per 10 s and 300 per 5 min                                                                                     |
| Messages: edit / delete       | 60 per minute                                                                                                     |
| Reactions (add and remove)    | 120 per minute                                                                                                    |
| Pins (pin and unpin)          | 30 per minute                                                                                                     |
| Receipts (read and delivered) | 300 per minute                                                                                                    |
| Uploads                       | 30 per minute (attachments), 20 per hour (avatars)                                                                |
| Conversations                 | 30 creations per minute and 300 per hour; 60 member changes per minute                                            |
| Search / sync                 | 60 / 120 per minute                                                                                               |
| Scheduled messages            | 100 creations per hour, 100 pending                                                                               |
| Sockets                       | 30 connections per minute, 30 open sockets per user, 120 events per 10 s per socket, 300 events per 10 s per user |
| Typing                        | At most 2 broadcasts per user, conversation and 3 s, whatever is sent                                             |

Other controls: Argon2 hashing limited to 2 concurrent hashes per process; every SQL statement is
bounded by a 15 s `statement_timeout`; producers of background jobs fail fast (2 s) when Redis is
down; sync tokens older than 30 days are refused (`410 SYNC_TOKEN_EXPIRED`), which bounds the
work one call can cause. Tests: `rate-limit.e2e`, `realtime.e2e` (rate limits), `presence.e2e`,
`sync.e2e`, `prisma.service.int`.

### Abuse reports and moderation

App stores require a way to report abuse in apps with user content. Users report a **message**
(with its sender), a **group**, or a **person** (`POST /api/v1/reports`, `category` and optional
`details` ≤ 500 characters; 20 reports per hour per user; `block: true` also blocks the person).
Administrators (`role = ADMIN`) work the queue at `GET /api/v1/admin/reports` (oldest open first)
and decide each report once (`PATCH /api/v1/admin/reports/:id`): `RESOLVED` or `DISMISSED`,
optionally deleting the message for everyone and suspending the account.

- Only someone who can see a message can report it; others get 404, as for any message.
  Reporting oneself is refused (`422 CANNOT_REPORT_SELF`); a direct conversation is reported
  through the person, not as a group.
- The message text is **copied into the report**, so a sender deleting the message does not
  destroy the evidence. Administrators see it, and how many open reports the person has.
- Filing the same report again returns the open one (no duplicates). A decided report cannot be
  decided again (`409 REPORT_ALREADY_CLOSED`).
- The reported user is never told who reported them; there is no API that could reveal it.
- Suspending through a report is the same action as `PATCH /admin/users/:id/status`: every
  session ends at once. Tests: `reports.e2e`.

### Error handling and headers

- Errors follow one contract (ADR-0003). Stack traces, SQL and internal messages never reach
  clients; unexpected errors are logged with the request id and answered as a generic 500
  (`security.e2e`, `app.e2e`).
- Helmet security headers, no `X-Powered-By`, a request id on every response; CORS is an
  explicit allowlist, also enforced on WebSocket upgrades.
- `GET /metrics` needs its own bearer token (`METRICS_TOKEN`, compared in constant time; a user
  token does not work) and answers 404 when none is configured. Metric labels are route
  patterns and fixed names, never ids, emails or URLs (`metrics.e2e`, docs/observability.md).

### Configuration

At startup the environment is validated and the process refuses to boot on errors, without
echoing values. In production it also refuses:

- the example secrets from `.env.example`;
- `TRUST_PROXY=true` (any client could choose its own IP and defeat per-IP limits);
- `LOG_FORMAT=pretty` and `MAIL_TRANSPORT=memory`.

It also refuses `PUSH_TRANSPORT=memory`, and anywhere it refuses incomplete provider settings:
`FCM_SERVICE_ACCOUNT` that is not a service-account key, `CAPTCHA_SECRET` missing for a
provider, `S3_BUCKET` missing, or only one of the two S3 keys.

It warns (without refusing) about `SWAGGER_ENABLED=true`, `MAIL_TRANSPORT=log`,
`PUSH_TRANSPORT=log`, an empty `CORS_ORIGINS` and a missing `METRICS_TOKEN`. Tests:
`env.validation.spec`.

### Dependencies

- `npm audit` reports **0 vulnerabilities** (production and development).
- Two transitive dependencies of the Prisma CLI are pinned forward with `overrides` in
  `package.json`: `mysql2` (≥ 3.24.5; two high advisories in ≤ 3.23.0) and `deepmerge-ts` (≥ 8;
  stack exhaustion). The Prisma CLI only loads them for MySQL connections and config merging;
  `prisma generate`, `migrate status`, `migrate deploy` and the drift check were re-run after the
  override.
- `sharp` was upgraded to 0.35 for the libvips advisories.
- Added for the provider integrations: the AWS SDK v3 S3 client and the OpenTelemetry SDK with
  its http, undici, pg and ioredis instrumentations. FCM, Google OAuth, CAPTCHA and clamd are
  spoken directly over `fetch` and TCP (no Firebase or ClamAV SDKs). `smtp-server` is a
  development dependency for the SMTP test.

## Accepted risks and known limitations

| Risk                                                                                            | Why accepted / mitigation                                                                                                                               |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No end-to-end encryption: the server can read messages                                          | A product and architecture decision (key management, multi-device, search and moderation all change); TLS in transit, PostgreSQL access control at rest |
| Without a CAPTCHA provider, a distributed login attack can lock the owner out for up to an hour | Configure `CAPTCHA_PROVIDER`; with it, the owner gets in by solving one                                                                                 |
| If the CAPTCHA provider is down, sign-in falls back to the plain limits                         | Availability over a third party; protection never drops below the failure limits                                                                        |
| Malware scanning only when ClamAV is configured, and only at upload                             | Off by default (`MALWARE_SCANNER=none`); files are still typed by content and never executed or rendered as pages                                       |
| Videos and audio are stored as uploaded (no transcoding)                                        | Containers are parsed and checked for real tracks; players on clients decode them, as with any messenger without transcoding                            |
| Push metadata goes through Google (and Apple): which device gets a push, when, and opaque ids   | Content never does; the trade-off of any mobile push                                                                                                    |
| Administrators read the text of reported messages                                               | Required for moderation; only for reported messages, and only by the ADMIN role                                                                         |
| Soft limits under concurrency (storage quota, open sockets)                                     | The overshoot is bounded by in-flight requests and by the connection rate limit                                                                         |
| Rate limits fall back to per-instance memory when Redis is down                                 | Weaker but never fail-open (ADR-0004)                                                                                                                   |
| Moderators of a group can delete lower-ranked members' messages                                 | Intended moderation feature; deletions are tombstones and are visible as such                                                                           |
| Message content of deleted messages is cleared, but backups keep it until they rotate           | Operational concern; backups must be encrypted and rotated                                                                                              |
| The local storage driver needs a shared volume with several instances                           | Use `STORAGE_DRIVER=s3` for several instances                                                                                                           |
| Read receipts and typing reveal activity to members of shared conversations                     | Product behaviour; read receipts can be turned off (direct conversations); everything is hidden between users with a block                              |

## Reporting

Security findings go to the maintainers privately (not as public issues). Include the request,
the expected and the actual behaviour; never include real users' data.
