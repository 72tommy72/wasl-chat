/**
 * OpenTelemetry tracing (docs/observability.md). `main.ts` and `worker.ts` import this module
 * first, before anything it instruments (http, fetch, pg, ioredis) is loaded.
 *
 * There is no Express or Nest instrumentation: the Express one produces no spans under Nest 12,
 * and the Nest one does not support Nest 12. Instead the HTTP server span is named after the
 * matched route (`GET /api/v1/conversations/:id`, with `http.route`) by `captureHttpRoute()`
 * in the HTTP metrics middleware, and database and Redis spans are its children.
 *
 * Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set; the
 * exporter reads the standard `OTEL_*` variables (headers, timeout, sampler, service name).
 *
 * What spans may contain: request paths without query strings (signed media URLs carry their
 * signature there), parameterised SQL without values, and Redis command names without
 * arguments. Never bodies, headers, tokens or message content.
 */
import { readFileSync } from 'node:fs';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { parseEnv } from 'node:util';

import type { Span } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { NodeSDK } from '@opentelemetry/sdk-node';
import type { SpanExporter } from '@opentelemetry/sdk-trace-base';

import { onTracingStop } from './observability/trace-context';

let sdk: NodeSDK | undefined;

/** Paths probed constantly; tracing them would only add noise. */
const UNTRACED_PATHS = /^\/(health(\/|$)|metrics$)/;

export interface TracingOptions {
  /** Replaces the OTLP exporter (tests). */
  exporter?: SpanExporter;
}

/** Starts the SDK if tracing is configured. Returns whether it did. */
export function startTracing(
  env: NodeJS.ProcessEnv = process.env,
  options: TracingOptions = {},
): boolean {
  if (sdk !== undefined) return true;
  const endpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const configured = options.exporter !== undefined || (endpoint !== undefined && endpoint !== '');
  if (!configured || env.OTEL_SDK_DISABLED === 'true') return false;

  sdk = new NodeSDK({
    serviceName: env.OTEL_SERVICE_NAME ?? 'chat-backend',
    traceExporter: options.exporter ?? new OTLPTraceExporter(),
    // Metrics and logs have their own pipelines (Prometheus, pino): traces only.
    metricReaders: [],
    logRecordProcessors: [],
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) => isUntraced(request.url),
        requestHook: (span, request) => {
          if ('headers' in request) redactIncoming(span, request);
          else redactOutgoing(span, request);
        },
      }),
      // fetch() is undici, not the http module: FCM, Google OAuth and CAPTCHA calls.
      new UndiciInstrumentation({ requestHook: redactFetch }),
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new IORedisInstrumentation({ dbStatementSerializer: (command) => command }),
    ],
  });
  sdk.start();
  onTracingStop(shutdownTracing);
  return true;
}

/** Flushes pending spans and stops the SDK (application shutdown). */
export async function shutdownTracing(): Promise<void> {
  const running = sdk;
  sdk = undefined;
  await running?.shutdown();
}

const pathOf = (url: string | undefined): string => (url ?? '/').split('?', 1)[0] ?? '/';

/** Health checks and metric scrapes are not traced. */
export function isUntraced(url: string | undefined): boolean {
  return UNTRACED_PATHS.test(pathOf(url));
}

/** The attributes a span needs from the request hooks below. */
type SpanAttributes = Pick<Span, 'setAttribute'>;

/** Incoming request attributes without the query string (old and new semantic conventions). */
export function redactIncoming(
  span: SpanAttributes,
  request: Pick<IncomingMessage, 'url' | 'headers'>,
): void {
  const path = pathOf(request.url);
  span.setAttribute('http.target', path);
  span.setAttribute('url.path', path);
  span.setAttribute('url.query', '');
  const host = request.headers.host ?? 'localhost';
  span.setAttribute('http.url', `http://${host}${path}`);
}

/** Outgoing request attributes (S3 through the AWS SDK) without the query string. */
export function redactOutgoing(
  span: SpanAttributes,
  request: Pick<ClientRequest, 'getHeader' | 'host' | 'protocol' | 'path'>,
): void {
  // The Host header carries a non-default port; `request.host` does not.
  const host = request.getHeader('host');
  const authority = typeof host === 'string' ? host : request.host;
  const url = `${request.protocol}//${authority}${pathOf(request.path)}`;
  span.setAttribute('url.full', url);
  span.setAttribute('http.url', url);
}

/** `fetch()` request attributes without the query string. */
export function redactFetch(span: SpanAttributes, request: { origin: string; path: string }): void {
  span.setAttribute('url.full', `${request.origin}${pathOf(request.path)}`);
  span.setAttribute('url.query', '');
}

/**
 * Local development: `OTEL_*` settings from `.env`, which Nest's ConfigModule reads only later,
 * after the instrumented modules are loaded. Variables already set in the environment win, as
 * with ConfigModule. Nothing else is read here.
 */
export function loadTracingSettings(env: NodeJS.ProcessEnv, path = '.env'): void {
  if (env.NODE_ENV === 'test') return;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return; // no .env file: production reads the real environment only
  }
  for (const [key, value] of Object.entries(parseEnv(text))) {
    if (key.startsWith('OTEL_') && value !== '' && env[key] === undefined) env[key] = value;
  }
}

loadTracingSettings(process.env);
startTracing();
