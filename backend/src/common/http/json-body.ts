import type { NextFunction, Request, Response } from 'express';

import { MalformedJsonException } from '../errors/app.exception';

/**
 * Chat payloads are small; attachments go through dedicated upload endpoints (Phase 9).
 * A tight limit caps memory use per request and makes large-body DoS cheaper to reject.
 */
export const JSON_BODY_LIMIT = '100kb';
export const JSON_BODY_LIMIT_BYTES = 100 * 1024;

/**
 * Error middleware mounted right after the JSON body parser. body-parser reports invalid JSON
 * as a SyntaxError whose message quotes the parser's internals ("Unexpected token } in JSON at
 * position 10"); it is replaced with a stable MALFORMED_JSON error. Other errors pass through.
 */
export function mapJsonParseErrors(
  error: unknown,
  _req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const isParseFailure =
    error instanceof SyntaxError && 'type' in error && error.type === 'entity.parse.failed';
  next(isParseFailure ? new MalformedJsonException() : error);
}
