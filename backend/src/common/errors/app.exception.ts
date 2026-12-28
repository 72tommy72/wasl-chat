import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Machine-readable error codes defined by this application.
 *
 * Errors without an explicit code fall back to the HTTP status name (e.g. `NOT_FOUND`),
 * see {@link defaultErrorCode}. Clients should branch on `code`, never on `message`.
 */
export const ErrorCode = {
  // Generic
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  MALFORMED_JSON: 'MALFORMED_JSON',
  /** No route matches the method + path (as opposed to NOT_FOUND: the resource does not exist). */
  ROUTE_NOT_FOUND: 'ROUTE_NOT_FOUND',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
  INTERNAL_SERVER_ERROR: 'INTERNAL_SERVER_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  FORBIDDEN: 'FORBIDDEN',
  CONFLICT: 'CONFLICT',
  // Authentication
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  INVALID_ACCESS_TOKEN: 'INVALID_ACCESS_TOKEN',
  ACCESS_TOKEN_EXPIRED: 'ACCESS_TOKEN_EXPIRED',
  SESSION_REVOKED: 'SESSION_REVOKED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED',
  ACCOUNT_SUSPENDED: 'ACCOUNT_SUSPENDED',
  INVALID_REFRESH_TOKEN: 'INVALID_REFRESH_TOKEN',
  REFRESH_TOKEN_REUSED: 'REFRESH_TOKEN_REUSED',
  INVALID_TOKEN: 'INVALID_TOKEN',
  PASSWORD_UNCHANGED: 'PASSWORD_UNCHANGED',
  INSUFFICIENT_ROLE: 'INSUFFICIENT_ROLE',
  CAPTCHA_REQUIRED: 'CAPTCHA_REQUIRED',
  CAPTCHA_INVALID: 'CAPTCHA_INVALID',
  // Users
  USERNAME_TAKEN: 'USERNAME_TAKEN',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  CANNOT_BLOCK_SELF: 'CANNOT_BLOCK_SELF',
  USER_BLOCKED: 'USER_BLOCKED',
  // Conversations
  CONVERSATION_NOT_FOUND: 'CONVERSATION_NOT_FOUND',
  CANNOT_MESSAGE_SELF: 'CANNOT_MESSAGE_SELF',
  NOT_A_GROUP: 'NOT_A_GROUP',
  INSUFFICIENT_GROUP_ROLE: 'INSUFFICIENT_GROUP_ROLE',
  GROUP_FULL: 'GROUP_FULL',
  MEMBER_NOT_FOUND: 'MEMBER_NOT_FOUND',
  INVALID_MEMBERS: 'INVALID_MEMBERS',
  OWNERSHIP_TRANSFER_REQUIRED: 'OWNERSHIP_TRANSFER_REQUIRED',
  // Messages
  MESSAGE_NOT_FOUND: 'MESSAGE_NOT_FOUND',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  EDIT_WINDOW_EXPIRED: 'EDIT_WINDOW_EXPIRED',
  MESSAGE_NOT_EDITABLE: 'MESSAGE_NOT_EDITABLE',
  NOT_MESSAGE_AUTHOR: 'NOT_MESSAGE_AUTHOR',
  INVALID_REPLY_TARGET: 'INVALID_REPLY_TARGET',
  ATTACHMENT_NOT_USABLE: 'ATTACHMENT_NOT_USABLE',
  EMPTY_MESSAGE: 'EMPTY_MESSAGE',
  RECIPIENT_UNAVAILABLE: 'RECIPIENT_UNAVAILABLE',
  MESSAGE_NOT_FORWARDABLE: 'MESSAGE_NOT_FORWARDABLE',
  // Attachments
  ATTACHMENT_NOT_FOUND: 'ATTACHMENT_NOT_FOUND',
  UNSUPPORTED_FILE_TYPE: 'UNSUPPORTED_FILE_TYPE',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  MEDIA_LINK_INVALID: 'MEDIA_LINK_INVALID',
  STORAGE_QUOTA_EXCEEDED: 'STORAGE_QUOTA_EXCEEDED',
  RANGE_NOT_SATISFIABLE: 'RANGE_NOT_SATISFIABLE',
  MALWARE_DETECTED: 'MALWARE_DETECTED',
  SCAN_UNAVAILABLE: 'SCAN_UNAVAILABLE',
  // Sync
  SYNC_TOKEN_EXPIRED: 'SYNC_TOKEN_EXPIRED',
  // Advanced features
  PIN_LIMIT_REACHED: 'PIN_LIMIT_REACHED',
  REACTION_LIMIT_REACHED: 'REACTION_LIMIT_REACHED',
  INVALID_THREAD_ROOT: 'INVALID_THREAD_ROOT',
  SCHEDULED_MESSAGE_NOT_EDITABLE: 'SCHEDULED_MESSAGE_NOT_EDITABLE',
  SCHEDULE_IN_PAST: 'SCHEDULE_IN_PAST',
  SCHEDULED_MESSAGE_NOT_FOUND: 'SCHEDULED_MESSAGE_NOT_FOUND',
  NOTIFICATION_NOT_FOUND: 'NOTIFICATION_NOT_FOUND',
  QUERY_TOO_SHORT: 'QUERY_TOO_SHORT',
  // Moderation
  REPORT_NOT_FOUND: 'REPORT_NOT_FOUND',
  REPORT_ALREADY_CLOSED: 'REPORT_ALREADY_CLOSED',
  CANNOT_REPORT_SELF: 'CANNOT_REPORT_SELF',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** One problem with the request, e.g. a single failed validation rule. */
export interface ErrorDetail {
  /** Dot-separated path of the offending input field, e.g. `members.0.userId`. */
  field?: string;
  /** Name of the rule that failed, e.g. `isEmail`. Stable enough for client-side i18n. */
  rule?: string;
  message: string;
}

/**
 * Base class for errors the application raises deliberately.
 *
 * The message and details are considered safe to show to clients; never put internal
 * state (SQL, stack traces, secrets) in them.
 */
export class AppException extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: string,
    message: string,
    readonly details?: readonly ErrorDetail[],
  ) {
    super(message, status, { errorCode: code });
  }
}

/** Request DTO validation failed. 422: the request was well-formed but semantically invalid. */
export class RequestValidationException extends AppException {
  constructor(details: readonly ErrorDetail[]) {
    super(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.VALIDATION_FAILED,
      'Request validation failed',
      details,
    );
  }
}

/** The request body is not valid JSON. 400: the request could not be parsed at all. */
export class MalformedJsonException extends AppException {
  constructor() {
    super(HttpStatus.BAD_REQUEST, ErrorCode.MALFORMED_JSON, 'Malformed JSON request body');
  }
}

/** `NOT_FOUND` for 404, `TOO_MANY_REQUESTS` for 429, ... — derived from Nest's `HttpStatus` enum. */
export function defaultErrorCode(status: number): string {
  // Numeric enums have a reverse mapping; unknown statuses have no entry.
  const name: string | undefined = HttpStatus[status];
  return name ?? `HTTP_${String(status)}`;
}
