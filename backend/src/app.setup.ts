import { RequestMethod, type NestApplicationOptions } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import type { HttpLogger } from 'pino-http';

import { JSON_BODY_LIMIT, mapJsonParseErrors } from './common/http/json-body';
import { HTTP_LOGGER } from './common/logging/http-logger';
import { REQUEST_ID_HEADER } from './common/logging/request-id';
import type { EnvironmentVariables } from './config/env.validation';
import { httpMetricsMiddleware } from './observability/http-metrics';
import { MetricsService } from './observability/metrics.service';
import { annotateActiveSpan } from './observability/trace-context';
import { RealtimeIoAdapter } from './realtime/realtime-io.adapter';
import { socketIoChannelPrefix } from './realtime/realtime.emitter';

export const API_PREFIX = 'api/v1';

/**
 * Options for `NestFactory.create()`. Shared with the e2e tests so they boot the application
 * exactly like production does.
 */
export const APP_OPTIONS = {
  bufferLogs: true,
  // Registered manually in configureApp(), after the request logger (see there).
  bodyParser: false,
} satisfies NestApplicationOptions;

/**
 * HTTP pipeline shared by main.ts and the e2e tests. Order matters:
 *
 * 1. request logger — assigns the request ID first, so every response (even a 400 from the body
 *    parser or a 404) carries `x-request-id` and gets a log line
 * 2. security headers
 * 3. CORS (explicit allowlist)
 * 4. JSON body parser with a size limit, then mapping of parse errors to MALFORMED_JSON
 * 5. global prefix; routes; global pipe and filter (registered in AppModule)
 */
export function configureApp(app: NestExpressApplication): void {
  const config = app.get(ConfigService<EnvironmentVariables, true>);

  app.useLogger(app.get(Logger));
  // Behind a load balancer, req.ip (rate limits, session records) must come from X-Forwarded-For
  // — but only for the configured proxies, or clients could spoof their address.
  app.set('trust proxy', config.get('TRUST_PROXY', { infer: true }));
  app.use(httpMetricsMiddleware(app.get(MetricsService)));
  app.use(app.get<HttpLogger>(HTTP_LOGGER));
  // Joins traces and logs: the request id (just assigned by the logger) on the request's span.
  app.use((request: { id?: unknown }, _response: unknown, next: () => void) => {
    if (typeof request.id === 'string') annotateActiveSpan('chat.request_id', request.id);
    next();
  });

  // Baseline security headers (the framework's own helper is not in this version).
  app.use((_request: unknown, response: { setHeader: (name: string, value: string) => void }, next: () => void) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-DNS-Prefetch-Control', 'off');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    next();
  });

  const allowedOrigins = config.get('CORS_ORIGINS', { infer: true });
  app.enableCors({
    // An array means "reflect the Origin only if it is listed"; an empty list allows none.
    origin: allowedOrigins,
    exposedHeaders: [REQUEST_ID_HEADER],
    maxAge: 600,
  });

  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  const logger = app.get(Logger);
  app.useWebSocketAdapter(
    new RealtimeIoAdapter(app, {
      allowedOrigins,
      redis: config.get('SOCKET_IO_REDIS_ADAPTER', { infer: true })
        ? {
            url: config.get('REDIS_URL', { infer: true }),
            channelPrefix: socketIoChannelPrefix(config),
          }
        : undefined,
      onRedisError: (error) => {
        logger.warn(
          `Socket.IO Redis adapter: ${error.message}; cross-instance events are paused`,
          'RealtimeIoAdapter',
        );
      },
    }),
  );
  app.use(mapJsonParseErrors);

  app.setGlobalPrefix(API_PREFIX, {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: 'health/{*check}', method: RequestMethod.GET },
      { path: 'metrics', method: RequestMethod.GET },
    ],
  });

  // SIGTERM (docker stop, Kubernetes) and SIGINT (Ctrl+C): new requests get 503, the gateway and
  // the HTTP server close (in-flight requests finish), workers finish their jobs, and only then
  // the database pool and Redis connections close (onApplicationShutdown, dependencies last).
  // Then the process exits. `useProcessExit` makes the
  // process exit through the 'exit' event, which is when pino flushes its buffered output;
  // re-raising the signal instead would drop the last log lines (verified during Phase 0).
  app.enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true });
}
