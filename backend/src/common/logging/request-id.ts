import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Upstream proxies/gateways may send their own request ID so logs correlate across services.
 * It is client-controlled input, so only a conservative charset and length are accepted:
 * anything else (CR/LF, spaces, commas from duplicated headers, JSON, huge values) is
 * replaced with a fresh ID instead of flowing into logs and response headers.
 */
const ACCEPTED_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function isAcceptableRequestId(value: unknown): value is string {
  return typeof value === 'string' && ACCEPTED_REQUEST_ID.test(value);
}

/** Used as pino-http's `genReqId`: picks the request ID and echoes it in the response. */
export function resolveRequestId(req: IncomingMessage, res: ServerResponse): string {
  const incoming = req.headers[REQUEST_ID_HEADER];
  const requestId = isAcceptableRequestId(incoming) ? incoming : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, requestId);
  return requestId;
}

/** Reads the ID assigned by {@link resolveRequestId}; `undefined` if logging middleware did not run. */
export function getRequestId(req: IncomingMessage): string | undefined {
  return typeof req.id === 'string' ? req.id : undefined;
}
