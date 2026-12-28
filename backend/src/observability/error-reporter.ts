import { Injectable } from '@nestjs/common';

import { MetricsService } from './metrics.service';

export type ErrorSource = 'http' | 'websocket' | 'job' | 'event' | 'process';

/** Where an unexpected error happened. Ids only, never payloads or user input. */
export interface ErrorContext {
  source: ErrorSource;
  requestId?: string | undefined;
  route?: string | undefined;
  userId?: string | undefined;
  event?: string | undefined;
  queue?: string | undefined;
  job?: string | undefined;
}

/**
 * Error tracking port. Every unexpected error — a 500, a failed WebSocket handler, a job that
 * failed for the last time, a failing event subscriber, an unhandled rejection — is reported here,
 * in addition to the log line written where it happened.
 *
 * The default implementation counts them (`chat_errors_total{source}`), so alerts work out of the
 * box. To send them to an error tracker (Sentry, Rollbar, …), provide another implementation:
 * `{ provide: ErrorReporter, useClass: SentryErrorReporter }` in ObservabilityModule
 * (docs/observability.md).
 */
export abstract class ErrorReporter {
  abstract report(error: unknown, context: ErrorContext): void;
}

@Injectable()
export class MetricsErrorReporter extends ErrorReporter {
  constructor(private readonly metrics: MetricsService) {
    super();
  }

  report(_error: unknown, context: ErrorContext): void {
    this.metrics.errors.inc({ source: context.source });
  }
}
