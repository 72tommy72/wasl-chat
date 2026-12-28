// Tracing first: it instruments http, fetch, pg and ioredis as they are loaded.
import './tracing';
import 'reflect-metadata';

import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module';
import { logUnhandledRejections } from './common/logging/unhandled-rejections';
import type { EnvironmentVariables } from './config/env.validation';
import { ErrorReporter } from './observability/error-reporter';
import { MetricsService } from './observability/metrics.service';
import { startWorkerHttp } from './observability/worker-http';

/**
 * Background job worker: the same application modules without the HTTP server or WebSocket
 * gateway. Run it as a separate process (`npm run start:worker`) to scale jobs independently and
 * set QUEUE_WORKERS_ENABLED=false on the API instances. Realtime events raised by jobs reach
 * clients through the Socket.IO Redis emitter.
 */
async function bootstrap(): Promise<void> {
  if (process.env.QUEUE_WORKERS_ENABLED === 'false') {
    throw new Error('QUEUE_WORKERS_ENABLED=false: this process would not run any worker');
  }
  const app = await NestFactory.createApplicationContext(AppModule, {
    bufferLogs: true,
    abortOnError: false,
  });
  app.useLogger(app.get(Logger));
  logUnhandledRejections(app.get(Logger), app.get(ErrorReporter));
  // SIGTERM: stop taking jobs, let running ones finish (BullMQ Worker.close), then exit.
  app.enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true });
  const config = app.get(ConfigService<EnvironmentVariables, true>);
  const port = config.get('WORKER_HTTP_PORT', { infer: true });
  if (port !== undefined) {
    await startWorkerHttp(app.get(MetricsService), {
      port,
      host: config.get('HOST', { infer: true }),
      metricsToken: config.get('METRICS_TOKEN', { infer: true }),
    });
    app.get(Logger).log(`Health and metrics on port ${String(port)}`, 'Bootstrap');
  }
  app.get(Logger).log('Worker started', 'Bootstrap');
}

bootstrap().catch((error: unknown) => {
  console.error('Worker failed to start:', error);
  process.exit(1);
});
