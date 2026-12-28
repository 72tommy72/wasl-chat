import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import {
  AppException,
  defaultErrorCode,
  MalformedJsonException,
  RequestValidationException,
} from './app.exception';
import { normalizeError } from './error-response';

describe('normalizeError', () => {
  it('passes AppException code, message and details through', () => {
    const details = [{ field: 'email', rule: 'isEmail', message: 'email must be an email' }];

    expect(normalizeError(new RequestValidationException(details))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
      message: 'Request validation failed',
      details,
      unexpected: false,
    });
  });

  it('supports domain-specific codes', () => {
    const error = normalizeError(
      new AppException(HttpStatus.CONFLICT, 'USERNAME_TAKEN', 'Username is already taken'),
    );
    expect(error).toEqual({
      status: 409,
      code: 'USERNAME_TAKEN',
      message: 'Username is already taken',
      unexpected: false,
    });
  });

  it('maps the malformed JSON error to 400 MALFORMED_JSON', () => {
    expect(normalizeError(new MalformedJsonException())).toMatchObject({
      status: 400,
      code: 'MALFORMED_JSON',
    });
  });

  it.each([
    [new BadRequestException('Bad cursor'), 400, 'BAD_REQUEST', 'Bad cursor'],
    [new NotFoundException('Conversation not found'), 404, 'NOT_FOUND', 'Conversation not found'],
    [new ConflictException('Already a member'), 409, 'CONFLICT', 'Already a member'],
    [new HttpException('Slow down', 429), 429, 'TOO_MANY_REQUESTS', 'Slow down'],
  ])('keeps status and message of 4xx HttpException %#', (exception, status, code, message) => {
    expect(normalizeError(exception)).toEqual({ status, code, message, unexpected: false });
  });

  it('uses the errorCode option of Nest HttpExceptions when present', () => {
    const exception = new BadRequestException('Bad cursor', { errorCode: 'INVALID_CURSOR' });
    expect(normalizeError(exception).code).toBe('INVALID_CURSOR');
  });

  it('hides the message of 5xx HttpExceptions and flags them as unexpected', () => {
    expect(
      normalizeError(new InternalServerErrorException('connect ECONNREFUSED 10.0.0.5:5432')),
    ).toEqual({
      status: 500,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      unexpected: true,
    });
    expect(normalizeError(new ServiceUnavailableException('redis cluster down'))).toMatchObject({
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service Unavailable',
    });
  });

  it('keeps the status of exposed client errors from body-parser, with a generic message', () => {
    const tooLarge = Object.assign(new Error('request entity too large'), {
      status: 413,
      statusCode: 413,
      expose: true,
      type: 'entity.too.large',
    });
    expect(normalizeError(tooLarge)).toEqual({
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Payload Too Large',
      unexpected: false,
    });
  });

  it('does not trust status codes on errors that are not marked as exposed', () => {
    const driverError = Object.assign(new Error('relation "users" does not exist'), {
      status: 404,
    });
    expect(normalizeError(driverError)).toMatchObject({ status: 500, unexpected: true });
  });

  it.each([
    new TypeError("Cannot read properties of undefined (reading 'id')"),
    new Error('password authentication failed for user "chat"'),
    'a thrown string',
    undefined,
  ])('turns anything else into a generic 500 (%#)', (thrown) => {
    expect(normalizeError(thrown)).toEqual({
      status: 500,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      unexpected: true,
    });
  });
});

describe('defaultErrorCode', () => {
  it('derives codes from the HTTP status name', () => {
    expect(defaultErrorCode(401)).toBe('UNAUTHORIZED');
    expect(defaultErrorCode(403)).toBe('FORBIDDEN');
    expect(defaultErrorCode(422)).toBe('UNPROCESSABLE_ENTITY');
  });

  it('falls back to HTTP_<status> for statuses without a name', () => {
    expect(defaultErrorCode(499)).toBe('HTTP_499');
  });
});
