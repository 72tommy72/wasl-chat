import { NotFoundException } from '@nestjs/common';
import { HttpAdapterHost, type AbstractHttpAdapter } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import type { Request, Response } from 'express';
import type { PinoLogger } from 'nestjs-pino';

import { AllExceptionsFilter } from './all-exceptions.filter';
import type { ErrorResponseBody } from './error-response';

interface FakeAdapter {
  isHeadersSent: jest.Mock<boolean, [Response]>;
  end: jest.Mock<undefined, [Response]>;
  reply: jest.Mock<undefined, [Response, ErrorResponseBody, number]>;
}

function setup(options: { headersSent?: boolean } = {}) {
  const adapter: FakeAdapter = {
    isHeadersSent: jest.fn<boolean, [Response]>(() => options.headersSent ?? false),
    end: jest.fn<undefined, [Response]>(),
    reply: jest.fn<undefined, [Response, ErrorResponseBody, number]>(),
  };
  const adapterHost = new HttpAdapterHost();
  adapterHost.httpAdapter = adapter as unknown as AbstractHttpAdapter;
  const logger = { setContext: jest.fn(), error: jest.fn() };
  const reporter = { report: jest.fn() };
  const filter = new AllExceptionsFilter(adapterHost, logger as unknown as PinoLogger, reporter);

  const request = {
    id: 'req-123',
    method: 'GET',
    originalUrl: '/api/v1/conversations?cursor=abc&token=secret',
  } as unknown as Request;
  const response = {} as Response;
  const host = new ExecutionContextHost([request, response]);

  const lastBody = (): ErrorResponseBody => {
    const call = adapter.reply.mock.calls.at(-1);
    if (call === undefined) throw new Error('reply was not called');
    return call[1];
  };

  return { filter, adapter, logger, reporter, request, response, host, lastBody };
}

describe('AllExceptionsFilter', () => {
  it('writes the standard error body with request id, timestamp and path without query', () => {
    const { filter, adapter, host, response, lastBody } = setup();

    filter.catch(new NotFoundException('Conversation not found'), host);

    expect(adapter.reply).toHaveBeenCalledWith(response, expect.any(Object), 404);
    expect(lastBody()).toEqual({
      error: {
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Conversation not found',
        requestId: 'req-123',
        timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as string,
        path: '/api/v1/conversations',
      },
    });
  });

  it('rewrites the router 404 so the query string is not echoed', () => {
    const { filter, host, request, lastBody } = setup();

    filter.catch(new NotFoundException(`Cannot GET ${request.originalUrl}`), host);

    expect(lastBody().error).toMatchObject({
      code: 'ROUTE_NOT_FOUND',
      message: 'Cannot GET /api/v1/conversations',
    });
    expect(JSON.stringify(lastBody())).not.toContain('secret');
  });

  it('logs unexpected errors with the original exception, but responds generically', () => {
    const { filter, host, logger, lastBody } = setup();
    const cause = new Error('duplicate key value violates unique constraint "users_email_key"');

    filter.catch(cause, host);

    expect(logger.error).toHaveBeenCalledWith({ err: cause }, expect.any(String));
    expect(lastBody().error).toMatchObject({
      statusCode: 500,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
    });
    expect(JSON.stringify(lastBody())).not.toContain('users_email_key');
  });

  it('does not log expected client errors', () => {
    const { filter, host, logger } = setup();

    filter.catch(new NotFoundException(), host);

    expect(logger.error).not.toHaveBeenCalled();
  });

  it('only ends the response when headers were already sent', () => {
    const { filter, adapter, host, response } = setup({ headersSent: true });

    filter.catch(new Error('stream failed'), host);

    expect(adapter.reply).not.toHaveBeenCalled();
    expect(adapter.end).toHaveBeenCalledWith(response);
  });

  it('uses null when no request id was assigned', () => {
    const { filter, host, request, lastBody } = setup();
    Object.assign(request, { id: undefined });

    filter.catch(new NotFoundException(), host);

    expect(lastBody().error.requestId).toBeNull();
  });

  it('reports unexpected errors to the error tracker, and only those', () => {
    const { filter, host, reporter } = setup();

    filter.catch(new NotFoundException('Conversation not found'), host);
    expect(reporter.report).not.toHaveBeenCalled();

    const failure = new Error('connection terminated unexpectedly');
    filter.catch(failure, host);
    expect(reporter.report).toHaveBeenCalledWith(failure, {
      source: 'http',
      requestId: 'req-123',
      route: undefined,
      userId: undefined,
    });
  });
});
