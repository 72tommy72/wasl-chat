import {
  Catch,
  HttpStatus,
  NotFoundException,
  Optional,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Request, Response } from 'express';
import { PinoLogger } from 'nestjs-pino';

import { ErrorReporter } from '../../observability/error-reporter';
import { stripQueryString } from '../http/url';
import { requestProps } from '../logging/http-logger';
import { getRequestId } from '../logging/request-id';
import { AppException, ErrorCode } from './app.exception';
import { normalizeError, type ErrorResponseBody } from './error-response';

/**
 * Turns every exception raised during an HTTP request into the standard error body.
 * Stack traces, driver errors and other internals only ever go to the logs.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly logger: PinoLogger,
    @Optional() private readonly reporter?: ErrorReporter,
  ) {
    this.logger.setContext(AllExceptionsFilter.name);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const { httpAdapter } = this.adapterHost;
    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const path = stripQueryString(request.originalUrl);
    const error = normalizeError(
      isRouteNotFound(exception, request) ? routeNotFound(request.method, path) : exception,
    );

    if (error.unexpected) {
      this.logger.error({ err: exception }, 'Unhandled exception while processing request');
      const { route, userId } = requestProps(request);
      this.reporter?.report(exception, {
        source: 'http',
        requestId: getRequestId(request),
        route,
        userId,
      });
    }

    if (httpAdapter.isHeadersSent(response)) {
      // Too late to send an error body (e.g. a stream failed half-way); just end the response.
      httpAdapter.end(response);
      return;
    }

    const body: ErrorResponseBody = {
      error: {
        statusCode: error.status,
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
        requestId: getRequestId(request) ?? null,
        timestamp: new Date().toISOString(),
        path,
      },
    };
    httpAdapter.reply(response, body, error.status);
  }
}

/**
 * Nest's fallback handler throws `NotFoundException("Cannot GET /url?query")`. It is recognised by
 * its exact message and rewritten so the query string (which may hold tokens) is not echoed back.
 */
function isRouteNotFound(exception: unknown, request: Request): boolean {
  return (
    exception instanceof NotFoundException &&
    exception.message === `Cannot ${request.method} ${request.originalUrl}`
  );
}

function routeNotFound(method: string, path: string): AppException {
  return new AppException(
    HttpStatus.NOT_FOUND,
    ErrorCode.ROUTE_NOT_FOUND,
    `Cannot ${method} ${path}`,
  );
}
