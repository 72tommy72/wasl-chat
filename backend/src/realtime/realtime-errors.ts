import { HttpException } from '@nestjs/common';

import { AppException, defaultErrorCode, ErrorCode } from '../common/errors/app.exception';
import type { AckError } from './realtime.types';

/** Known errors keep their code and message; anything else becomes a generic internal error. */
export function toAckError(error: unknown): AckError {
  if (error instanceof AppException) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  if (error instanceof HttpException) {
    return { code: defaultErrorCode(error.getStatus()), message: error.message };
  }
  return { code: ErrorCode.INTERNAL_SERVER_ERROR, message: 'Internal server error' };
}

export function isExpectedError(error: unknown): boolean {
  return error instanceof HttpException && error.getStatus() < 500;
}

/**
 * Socket.IO rejects a handshake with an Error; `data` reaches the client as `err.data` in its
 * `connect_error` handler, so clients branch on `err.data.code` exactly like on HTTP errors.
 */
export function connectError(error: unknown): Error & { data: AckError } {
  const ack = toAckError(error);
  return Object.assign(new Error(ack.message), { data: ack });
}
