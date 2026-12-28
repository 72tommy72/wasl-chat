import { context, trace } from '@opentelemetry/api';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';

/**
 * The application's side of tracing, without the SDK: `src/tracing.ts` (loaded only by the
 * entry points) starts the SDK and registers how to stop it; everything else uses the API,
 * which is a no-op while tracing is off.
 */
let stop: (() => Promise<void>) | undefined;

export function onTracingStop(fn: () => Promise<void>): void {
  stop = fn;
}

/** Flushes pending spans and stops the SDK, if it runs (application shutdown). */
export async function stopTracing(): Promise<void> {
  const fn = stop;
  stop = undefined;
  await fn?.();
}

/** Adds an attribute to the active span, if any. */
export function annotateActiveSpan(key: string, value: string): void {
  trace.getActiveSpan()?.setAttribute(key, value);
}

/**
 * Names the incoming request's server span after its route pattern. Call it when the request
 * starts, while that span is active, and call the function it returns once the route is known
 * (the response's `finish` event): the HTTP instrumentation reads the route when the response
 * closes, sets `http.route` and renames the span to `GET /api/v1/conversations/:id`. Route
 * patterns, unlike URLs, hold no identifiers. A no-op while tracing is off.
 */
export function captureHttpRoute(): (route: string) => void {
  const metadata = getRPCMetadata(context.active());
  return (route) => {
    if (metadata?.type === RPCType.HTTP) metadata.route = route;
  };
}
