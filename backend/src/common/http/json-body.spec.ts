import type { Request, Response } from 'express';

import { MalformedJsonException } from '../errors/app.exception';
import { mapJsonParseErrors } from './json-body';

const req = {} as Request;
const res = {} as Response;

describe('mapJsonParseErrors', () => {
  it('replaces body-parser JSON syntax errors with MalformedJsonException', () => {
    const next = jest.fn();
    const parseError = Object.assign(
      new SyntaxError(`Expected property name or '}' in JSON at position 1`),
      { type: 'entity.parse.failed', status: 400, expose: true },
    );

    mapJsonParseErrors(parseError, req, res, next);

    expect(next).toHaveBeenCalledWith(expect.any(MalformedJsonException));
  });

  it.each([
    [
      'a payload-too-large error',
      Object.assign(new Error('too large'), { type: 'entity.too.large' }),
    ],
    ['a SyntaxError that did not come from the body parser', new SyntaxError('Unexpected token')],
    ['a plain error', new Error('boom')],
  ])('passes %s through unchanged', (_case, error) => {
    const next = jest.fn();

    mapJsonParseErrors(error, req, res, next);

    expect(next).toHaveBeenCalledWith(error);
  });
});
