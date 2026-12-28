// Tracing first: it instruments http, fetch, pg and ioredis as they are loaded.
import './tracing';
import 'reflect-metadata';

import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module';
import { logUnhandledRejections } from './common/logging/unhandled-rejections';
import { ErrorReporter } from './observability/error-reporter';
import { APP_OPTIONS, configureApp } from './app.setup';
import { startupWarnings, type EnvironmentVariables } from './config/env.validation';
import { setupSwagger, SWAGGER_PATH } from './swagger';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, APP_OPTIONS);
  configureApp(app);

  const config = app.get(ConfigService<EnvironmentVariables, true>);
  const logger = app.get(Logger);
  logUnhandledRejections(logger, app.get(ErrorReporter));

  const warnings = startupWarnings({
    NODE_ENV: config.get('NODE_ENV', { infer: true }),
    SWAGGER_ENABLED: config.get('SWAGGER_ENABLED', { infer: true }),
    MAIL_TRANSPORT: config.get('MAIL_TRANSPORT', { infer: true }),
    CORS_ORIGINS: config.get('CORS_ORIGINS', { infer: true }),
    METRICS_TOKEN: config.get('METRICS_TOKEN', { infer: true }),
    PUSH_TRANSPORT: config.get('PUSH_TRANSPORT', { infer: true }),
  });
  for (const warning of warnings) logger.warn(warning, 'Bootstrap');

  const swaggerEnabled = config.get('SWAGGER_ENABLED', { infer: true });
  if (swaggerEnabled) {
    setupSwagger(app);
  }

  const port = config.get('PORT', { infer: true });
  const host = config.get('HOST', { infer: true });
  await app.listen(port, host);

  logger.log(
    `HTTP server listening on http://${host}:${String(port)}` +
      (swaggerEnabled ? ` (API docs at /${SWAGGER_PATH})` : ''),
    'Bootstrap',
  );
}

bootstrap().catch((error: unknown) => {
  // The structured logger may not exist yet (e.g. invalid environment), so use stderr directly.
  console.error('Application failed to start:', error);
  // Exit explicitly: providers initialised before the failure (e.g. the Redis reconnect loop)
  // would otherwise keep the event loop alive and leave a half-started process running.
  process.exit(1);
});
