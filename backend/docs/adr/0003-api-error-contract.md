# ADR-0003: One error response contract for the whole API

- Status: Accepted
- Date: 2026-09-26
- Phase: 0

## Context

Clients (web, mobile, other services) need to handle errors programmatically, and support needs
to correlate a user's failed request with server logs. Responses must never expose stack traces,
SQL or driver errors, secrets, or tokens that arrived in query strings.

## Decision

Every error response, from any route or middleware, has this body:

```json
{
  "error": {
    "statusCode": 422,
    "code": "VALIDATION_FAILED",
    "message": "Request validation failed",
    "details": [{ "field": "email", "rule": "isEmail", "message": "email must be an email" }],
    "requestId": "9b2f7c1e-3a4d-4f7e-9c8b-2d1e0f6a5b4c",
    "timestamp": "2026-09-26T12:00:00.000Z",
    "path": "/api/v1/auth/register"
  }
}
```

- `code` is the machine-readable identifier; clients branch on it, never on `message`.
  Application codes live in `ErrorCode` (`src/common/errors/app.exception.ts`). Otherwise the
  code is the HTTP status name (`NOT_FOUND`, `TOO_MANY_REQUESTS`, ...).
- `details` is present only when there is something per-field to report. Submitted values are
  never echoed.
- `requestId` equals the `x-request-id` response header and the `req.id` field in logs.
- `path` never includes the query string.

Status code semantics:

| Status | Meaning                                             | Example code                    |
| ------ | --------------------------------------------------- | ------------------------------- |
| 400    | The request could not be parsed                     | `MALFORMED_JSON`, `BAD_REQUEST` |
| 401    | Not authenticated                                   | `UNAUTHORIZED`                  |
| 403    | Authenticated but not allowed                       | `FORBIDDEN`                     |
| 404    | Resource does not exist / no such route             | `NOT_FOUND`, `ROUTE_NOT_FOUND`  |
| 409    | Conflicts with current state (duplicates, versions) | `CONFLICT` or a domain code     |
| 413    | Body larger than the limit (100 kB for JSON)        | `PAYLOAD_TOO_LARGE`             |
| 422    | Well-formed but invalid (DTO validation)            | `VALIDATION_FAILED`             |
| 429    | Rate limited                                        | `TOO_MANY_REQUESTS`             |
| 500    | Bug or unexpected failure — generic message, logged | `INTERNAL_SERVER_ERROR`         |
| 503    | Temporarily unavailable (e.g. shutting down)        | `SERVICE_UNAVAILABLE`           |

Rules enforced by `normalizeError()` / `AllExceptionsFilter`:

- `AppException` (and subclasses) are ours: status, code, message and details pass through.
- Other 4xx `HttpException`s keep their message (Nest's own messages are safe).
- 5xx `HttpException`s and any non-HTTP error get a generic message. The original error is
  logged at `error` level with its stack trace.
- body-parser errors marked `expose: true` keep their status with a generic message. Invalid
  JSON is mapped to `MALFORMED_JSON` so parser internals ("Unexpected token } at position 10")
  are not returned.
- The router's `Cannot GET /path?query` 404 is rewritten to `ROUTE_NOT_FOUND` without the query.

Health endpoints are the one exception: they return their own small payloads (ADR-0004),
because infrastructure probes consume them.

The success envelope (`{ "data": ..., "meta": ... }` for paginated lists) is introduced with the
first business endpoints, in Phase 2. It is not built earlier, so that no unused abstraction
exists before then.

## Consequences

- Clients have a single error-parsing path.
- Adding a domain error is one line: `throw new AppException(HttpStatus.CONFLICT, 'USERNAME_TAKEN', '...')`.
- 422 vs 400 is a deliberate distinction clients can rely on.
