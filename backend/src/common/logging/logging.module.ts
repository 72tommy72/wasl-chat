import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LoggerModule, type Params } from 'nestjs-pino';
import type { HttpLogger } from 'pino-http';

import type { EnvironmentVariables } from '../../config/env.validation';
import { createHttpLogger, HTTP_LOGGER } from './http-logger';

@Module({
  providers: [
    {
      provide: HTTP_LOGGER,
      inject: [ConfigService],
      useFactory: (config: ConfigService<EnvironmentVariables, true>): HttpLogger =>
        createHttpLogger({
          level: config.get('LOG_LEVEL', { infer: true }),
          format: config.get('LOG_FORMAT', { infer: true }),
        }),
    },
  ],
  exports: [HTTP_LOGGER],
})
class HttpLoggerModule {}

/**
 * Structured logging for the whole application.
 *
 * `configureApp()` mounts the HTTP_LOGGER middleware itself, ahead of body parsing
 * (`useExisting: true`), so nestjs-pino only binds the request-scoped logger for `PinoLogger`
 * and reuses the same root pino instance for logs made outside a request.
 */
@Module({
  imports: [
    HttpLoggerModule,
    LoggerModule.forRootAsync({
      imports: [HttpLoggerModule],
      inject: [HTTP_LOGGER],
      useFactory: (httpLogger: HttpLogger): Params => ({
        pinoHttp: { logger: httpLogger.logger },
        useExisting: true,
      }),
    }),
  ],
  exports: [HttpLoggerModule],
})
export class LoggingModule {}
