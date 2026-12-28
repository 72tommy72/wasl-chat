import type { IncomingMessage, ServerResponse } from 'node:http';
import { hostname } from 'node:os';

import pino, { type DestinationStream, type LevelWithSilent, type LoggerOptions } from 'pino';
import { pinoHttp, type HttpLogger } from 'pino-http';

import type { LogFormat } from '../../config/env.validation';
import { stripQueryString } from '../http/url';
import { serializeError } from './error-serializer';
import { resolveRequestId } from './request-id';

/** DI token for the single pino-http middleware (and the root pino logger behind it). */
export const HTTP_LOGGER = Symbol('HTTP_LOGGER');

export const SERVICE_NAME = 'chat-backend';

/**
 * Keys redacted wherever they appear at the top level or one level deep in a log object.
 * Request/response headers and bodies are never logged in the first place (see serializers);
 * this is the safety net for application logs such as `logger.info({ dto }, ...)`.
 */
export const REDACTED_KEYS = [
  'password',
  'currentPassword',
  'newPassword',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'authorization',
  'cookie',
] as const;
const REDACT_PATHS = REDACTED_KEYS.flatMap((key) => [key, `*.${key}`]);

export interface HttpLoggerOptions {
  level: LevelWithSilent;
  format: LogFormat;
  /** Tests pass a stream to capture output. Not supported together with `format: 'pretty'`. */
  destination?: DestinationStream;
}

/** Shape of the `req` object pino-http hands to a custom serializer (already wrapped by pino-std-serializers). */
interface SerializableRequest {
  id: unknown;
  method: string;
  url: string;
}

interface SerializableResponse {
  statusCode: number;
}

export interface LoggedRequest {
  id: unknown;
  method: string;
  /** Path only: query strings can carry tokens (reset links, socket auth) and are dropped. */
  url: string;
}

/** The request is serialized once, when the request starts — before routing. */
export function serializeRequest(req: SerializableRequest): LoggedRequest {
  return { id: req.id, method: req.method, url: stripQueryString(req.url) };
}

/**
 * Evaluated again when the response finishes, by which time Express has matched a route and the
 * auth guard has identified the caller:
 * - `route`: the pattern (`/api/v1/conversations/:id`), which groups requests far better than raw
 *   URLs in dashboards. Absent for unmatched requests (404).
 * - `userId`: the authenticated user, when there is one.
 */
export function requestProps(req: IncomingMessage): { route?: string; userId?: string } {
  const props: { route?: string; userId?: string } = {};
  if (
    'route' in req &&
    typeof req.route === 'object' &&
    req.route !== null &&
    'path' in req.route &&
    typeof req.route.path === 'string'
  ) {
    props.route = req.route.path;
  }
  if (
    'user' in req &&
    typeof req.user === 'object' &&
    req.user !== null &&
    'id' in req.user &&
    typeof req.user.id === 'string'
  ) {
    props.userId = req.user.id;
  }
  return props;
}

export function serializeResponse(res: SerializableResponse): { statusCode: number } {
  return { statusCode: res.statusCode };
}

/** Health probes and metric scrapes: frequent, machine-made, not worth a log line each. */
export function isHealthCheckUrl(url: string | undefined): boolean {
  if (url === undefined) {
    return false;
  }
  const path = stripQueryString(url);
  return path === '/health' || path.startsWith('/health/') || path === '/metrics';
}

function levelForResponse(
  _req: IncomingMessage,
  res: ServerResponse,
  err: Error | undefined,
): LevelWithSilent {
  if (err !== undefined || res.statusCode >= 500) return 'error';
  if (res.statusCode >= 400) return 'warn';
  return 'info';
}

export function createRootLogger(options: HttpLoggerOptions): pino.Logger {
  const loggerOptions: LoggerOptions = {
    level: options.level,
    base: { service: SERVICE_NAME, pid: process.pid, hostname: hostname() },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    serializers: { err: serializeError },
  };

  if (options.format === 'pretty') {
    if (options.destination !== undefined) {
      throw new Error('A custom log destination cannot be combined with LOG_FORMAT=pretty');
    }
    return pino({
      ...loggerOptions,
      transport: {
        target: 'pino-pretty',
        options: {
          singleLine: true,
          translateTime: 'SYS:HH:MM:ss.l',
          ignore: 'pid,hostname,service',
        },
      },
    });
  }

  // String levels ("warn" instead of 40) are easier to query in log aggregators.
  const jsonOptions: LoggerOptions = {
    ...loggerOptions,
    formatters: { level: (label) => ({ level: label }) },
  };
  return options.destination === undefined
    ? pino(jsonOptions)
    : pino(jsonOptions, options.destination);
}

/**
 * Builds the HTTP logging middleware. It assigns the request ID and writes one structured line
 * per request (method, path, route pattern, status, duration). It must be mounted before the body
 * parser so that requests rejected during parsing are still logged and correlated.
 */
export function createHttpLogger(options: HttpLoggerOptions): HttpLogger {
  return pinoHttp({
    logger: createRootLogger(options),
    genReqId: resolveRequestId,
    customLogLevel: levelForResponse,
    customSuccessMessage: () => 'request completed',
    customErrorMessage: () => 'request failed',
    // Probes and metric scrapes hit these every few seconds; health failures are logged by
    // HealthService, and health checks still appear in the HTTP metrics.
    autoLogging: { ignore: (req) => isHealthCheckUrl(req.url) },
    serializers: { req: serializeRequest, res: serializeResponse, err: serializeError },
    customProps: requestProps,
  });
}
