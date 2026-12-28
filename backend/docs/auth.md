# Authentication

All routes require a valid access token unless they are marked `@Public()` (secure by default:
`AccessTokenGuard` is global). Tokens travel in the `Authorization: Bearer` header only, never in
cookies, so CSRF does not apply to the API.

## Tokens

| Token                               | Format                                                                                                                                  | Lifetime                                                                                                   | Stored as                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Access token                        | JWT, HS256 (algorithm pinned on verify), `iss=chat-backend`, `aud=chat-api`, claims `sub` (user), `sid` (session), `role`, `typ=access` | `JWT_ACCESS_TTL_SECONDS` (15 min)                                                                          | not stored                   |
| Refresh token                       | 256 random bits, base64url (opaque)                                                                                                     | `REFRESH_TOKEN_TTL_DAYS` (30 d), never beyond the session's absolute expiry (`SESSION_MAX_AGE_DAYS`, 90 d) | SHA-256 in `refresh_tokens`  |
| Email verification / password reset | 256 random bits, base64url                                                                                                              | 24 h / 30 min, single use                                                                                  | SHA-256 in `one_time_tokens` |

Opaque tokens are hashed with SHA-256 rather than a slow KDF. They have 256 bits of entropy, so
brute force is not a concern, and a plain hash lets them be looked up through a unique index.

Every authenticated request checks the JWT, then checks that its session is still active and the
account is ACTIVE. That check goes through a Redis cache with a 30 s TTL, invalidated on every
revocation, and falls back to the database. This is what makes logout, "sign out other devices",
password changes and suspensions take effect immediately instead of when the token expires.

The cache is guarded by an invalidation generation, so a request that loaded the session just
before a logout committed cannot write the still-active copy back (see `docs/redis.md`).
Invalidations that fail during a Redis outage are replayed on reconnect.

## Passwords

- **Argon2id** using Node's built-in `crypto.argon2` (no native addon). Parameters follow the
  OWASP baseline: m = 19 MiB, t = 2, p = 1. Hashes are stored as PHC strings, so parameters can be
  raised later: `needsRehash()` upgrades a hash on the user's next login.
- **Policy:** 10–128 characters, nothing else (NIST SP 800-63B). Input is NFKC-normalised before
  hashing.
- Verification compares in constant time (`timingSafeEqual`).

## Flows

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant M as Email
  C->>A: POST /auth/register {email, username, displayName, password}
  A-->>C: 202 (same body whether or not the email exists)
  A--)M: verification link (or "someone tried to sign up" for an existing address)
  C->>A: POST /auth/verify-email {token}
  A-->>C: 204
  C->>A: POST /auth/login {email, password, deviceName?}
  A-->>C: 200 {user, tokens}
  Note over C,A: … access token expires …
  C->>A: POST /auth/refresh {refreshToken}
  A-->>C: 200 new {accessToken, refreshToken} — the old refresh token is consumed
```

| Endpoint                         | Auth   | Result | Notes                                                                                                      |
| -------------------------------- | ------ | ------ | ---------------------------------------------------------------------------------------------------------- |
| `POST /auth/register`            | public | 202    | 409 `USERNAME_TAKEN` (usernames are public); email conflicts look like success.                            |
| `POST /auth/verify-email`        | public | 204    | 400 `INVALID_TOKEN` if unknown/expired/used.                                                               |
| `POST /auth/resend-verification` | public | 202    | Always 202.                                                                                                |
| `POST /auth/login`               | public | 200    | 401 `INVALID_CREDENTIALS`; 403 `EMAIL_NOT_VERIFIED` / `ACCOUNT_SUSPENDED` only after the correct password. |
| `POST /auth/refresh`             | public | 200    | 401 `INVALID_REFRESH_TOKEN` / `REFRESH_TOKEN_REUSED`.                                                      |
| `POST /auth/logout`              | bearer | 204    | Revokes the current session.                                                                               |
| `POST /auth/logout-all`          | bearer | 204    | Revokes every session.                                                                                     |
| `POST /auth/change-password`     | bearer | 204    | Requires the current password; other sessions are revoked.                                                 |
| `POST /auth/forgot-password`     | public | 202    | Always 202; email only for active accounts.                                                                |
| `POST /auth/reset-password`      | public | 204    | Single-use token; verifies the email; revokes every session.                                               |
| `GET /auth/sessions`             | bearer | 200    | Active devices; `current` marks the caller's session.                                                      |
| `DELETE /auth/sessions/:id`      | bearer | 204    | 404 for sessions that are not yours (no probing of other users' ids).                                      |

### Refresh token rotation and replay detection

1. Every refresh consumes the presented token (`used_at` set by a conditional `UPDATE … WHERE
used_at IS NULL`) and issues a new one in the same transaction. Of several concurrent
   rotations of one token, exactly one wins (covered by an integration test).
2. A consumed token presented again:
   - **within 10 s** of its rotation: answered with 401 `REFRESH_TOKEN_REUSED`, and the session
     survives. This is two tabs refreshing at once, not an attack;
   - **later**: the token leaked. The whole session is revoked (`REFRESH_TOKEN_REUSE`), which
     signs out both the attacker and the legitimate device, and a security event is logged.
3. A refresh never extends the session beyond its absolute expiry.

### Not revealing which emails are registered

- `register`, `resend-verification` and `forgot-password` answer `202` with an identical body in
  every case. Mail is sent asynchronously, so response time does not depend on the outcome.
  `register` hashes the password on both paths.
- `login` returns the same `INVALID_CREDENTIALS` for unknown emails, wrong passwords and
  deactivated accounts, after a dummy Argon2 verification when the account does not exist.
- An attempt to register an existing email sends that inbox an "account already exists" email
  instead of a verification link, so the owner learns what happened and nobody else does.

## Rate limits

Redis fixed-window counters (atomic Lua `INCR` + `PEXPIRE`) shared by all instances. Subjects
(IPs, emails, user ids) are hashed before they become keys. If Redis is unavailable, limits fall
back to per-instance memory rather than switching off. On exceeding a limit the API answers
429 `TOO_MANY_REQUESTS` with `Retry-After`.

| Policy                         | Limit                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------- |
| `auth:login:ip`                | 20 attempts / 5 min per IP                                                            |
| `auth:login-failures:email-ip` | 10 **failures** / 15 min per (account, IP): that IP is refused for that account       |
| `auth:login-failures:email`    | 100 **failures** / hour per account, from any number of IPs (distributed brute force) |
| `auth:register:ip` / `:email`  | 10 / hour, 5 / hour                                                                   |
| `mail:account-exists`          | at most 1 "account already exists" email per address per hour (inbox flooding)        |
| `auth:forgot:ip` / `:email`    | 10 / hour, 3 / hour                                                                   |
| `auth:resend:ip` / `:email`    | 10 / hour, 3 / hour                                                                   |
| `auth:reset:ip`                | 20 / hour                                                                             |
| `auth:verify:ip`               | 30 / hour                                                                             |
| `auth:refresh:ip`              | 60 / minute                                                                           |
| `auth:change-password:user`    | 10 / hour                                                                             |
| `users:deactivate:user`        | 5 / hour (each attempt verifies a password)                                           |

- Login limits count **failures**, checked before the password is verified (a peek, which does
  not count). Successful sign-ins never count, so the owner of an account under attack can still
  sign in from their own network while the attacking IP is blocked (tested).
- Without a CAPTCHA provider, the per-account ceiling is a trade-off: a distributed attack gets
  at most 100 guesses per hour, at the price that such an attack can also lock the owner out for
  up to an hour. The CAPTCHA step-up below removes that trade-off.
- Password hashing (Argon2id, 19 MiB per hash) runs at most 2 at a time per process, queued
  beyond that, so a burst of logins or registrations cannot exhaust memory.

Limits for the rest of the API (messages, reactions, pins, receipts, uploads, search, sync,
sockets) are listed in `docs/security.md`.

Client IPs come from `req.ip`, which honours `TRUST_PROXY`. Configure it to the number of proxy
hops (or the proxies' addresses) in front of the API, or every user behind the load balancer
shares one IP. Never trust `X-Forwarded-For` from arbitrary clients.

### CAPTCHA step-up after failed sign-ins

With `CAPTCHA_PROVIDER=turnstile` (Cloudflare) or `hcaptcha` and its server-side
`CAPTCHA_SECRET`, an account that has collected `CAPTCHA_AFTER_FAILURES` failed sign-ins
(default 5) in the last hour, from any IPs, asks for a CAPTCHA:

1. `POST /auth/login` without `captchaToken` answers `403 CAPTCHA_REQUIRED`; the error's
   `details[0].rule` names the provider, so the client knows which widget to show.
2. The client shows the widget (site key configured in the client) and repeats the request with
   `captchaToken`. The server verifies it with the provider's `siteverify` API (5 s timeout),
   passing the client IP.
3. A rejected or expired token answers `403 CAPTCHA_INVALID`. A valid one lets the attempt
   through **even past the 100-failure ceiling**, so the owner can always sign in by solving
   one, while an attacker has to solve one per guess. A wrong password still counts as a failure.

- Only the per-account limit is lifted. The per-(account, IP) limit still blocks an IP that keeps
  guessing, CAPTCHA or not.
- **Provider down** (timeout, 5xx, or our secret refused, which is logged as an error): the
  attempt falls back to the plain per-account limit. Sign-in never depends on a third party
  being up, and protection never drops below the limits above.
- Tokens and secrets are never logged.

## Sessions and devices

A session is created per login and records device name, user agent and IP. Revoking a session
publishes the `session.revoked` domain event. The realtime gateway uses it to disconnect that
device's sockets.

`GET /api/v1/auth/sessions` lists the caller's active sessions with, for each one:

- `current`: the session making the request;
- `online`: whether that device has a live socket right now, from the Redis presence registry
  (`null` when Redis is unavailable, rather than a guess);
- `pushEnabled`: whether the device registered a push token (docs/notifications.md).

Revoking a session also deletes its push token, so a signed-out device stops receiving pushes.
