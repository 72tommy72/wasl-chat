import { HttpException, HttpStatus } from '@nestjs/common';
import { STATUS_CODES } from 'node:http';

import { AppException, defaultErrorCode, ErrorCode, type ErrorDetail } from './app.exception';

/** Body of every error response. Documented in docs/adr/0003-api-error-contract.md. */
export interface ErrorResponseBody {
  error: {
    statusCode: number;
    code: string;
    message: string;
    details?: readonly ErrorDetail[];
    requestId: string | null;
    timestamp: string;
    path: string;
  };
}

export interface NormalizedError {
  status: number;
  code: string;
  /** Safe to return to the client. */
  message: string;
  details?: readonly ErrorDetail[];
  /** Not raised deliberately by our code or a client mistake: log it with the stack trace. */
  unexpected: boolean;
}

/**
 * Maps anything thrown while handling a request to a client-safe error.
 *
 * - AppException: our own errors, passed through (code, message, details).
 * - HttpException 4xx: status and message kept (Nest's own messages are safe, e.g. "Cannot GET /x").
 * - HttpException 5xx: generic message, since third-party code may put internals in it.
 * - http-errors with `expose: true` (body-parser, e.g. 413): status kept, generic message.
 * - Anything else (TypeError, database driver errors, ...): 500 with a generic message.
 */
export function normalizeError(exception: unknown): NormalizedError {
  if (exception instanceof AppException) {
    const status = exception.getStatus();
    return {
      status,
      code: exception.code,
      message: exception.message,
      ...(exception.details === undefined ? {} : { details: exception.details }),
      unexpected: status >= 500,
    };
  }

  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const isServerError = status >= 500;
    return {
      status,
      code: (exception as { code?: string }).code ?? defaultErrorCode(status),
      message: isServerError ? genericMessage(status) : exception.message,
      unexpected: isServerError,
    };
  }

  const clientErrorStatus = exposedClientErrorStatus(exception);
  if (clientErrorStatus !== undefined) {
    return {
      status: clientErrorStatus,
      code: defaultErrorCode(clientErrorStatus),
      message: genericMessage(clientErrorStatus),
      unexpected: false,
    };
  }

  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    code: ErrorCode.INTERNAL_SERVER_ERROR,
    message: genericMessage(HttpStatus.INTERNAL_SERVER_ERROR),
    unexpected: true,
  };
}

function genericMessage(status: number): string {
  return STATUS_CODES[status] ?? 'Error';
}

/** http-errors convention (used by body-parser): `{ status: 4xx, expose: true }`. */
function exposedClientErrorStatus(exception: unknown): number | undefined {
  if (
    typeof exception === 'object' &&
    exception !== null &&
    'status' in exception &&
    'expose' in exception &&
    typeof exception.status === 'number' &&
    exception.expose === true &&
    exception.status >= 400 &&
    exception.status < 500
  ) {
    return exception.status;
  }
  return undefined;
}
