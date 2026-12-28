import type { Logger } from 'nestjs-pino';

import type { ErrorReporter } from '../../observability/error-reporter';

/**
 * A promise rejected with nobody listening is a bug, but it concerns one operation: by default
 * Node ends the process for it, which here would drop every connected socket of the instance.
 * It is logged as an error (with the stack) and reported instead, so it is found and fixed.
 * Synchronous uncaught exceptions still end the process: state may be half-updated after one.
 */
export function logUnhandledRejections(logger: Logger, reporter: ErrorReporter): void {
  process.on('unhandledRejection', (reason: unknown) => {
    logger.error({ err: reason }, 'Unhandled promise rejection', 'Process');
    reporter.report(reason, { source: 'process' });
  });
}
