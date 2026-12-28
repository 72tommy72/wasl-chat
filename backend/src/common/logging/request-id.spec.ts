import type { IncomingMessage, ServerResponse } from 'node:http';

import { getRequestId, isAcceptableRequestId, resolveRequestId } from './request-id';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function exchange(headerValue?: string | string[]) {
  const req = {
    headers: headerValue === undefined ? {} : { 'x-request-id': headerValue },
  } as unknown as IncomingMessage;
  const setHeader = jest.fn();
  const res = { setHeader } as unknown as ServerResponse;
  return { req, res, setHeader };
}

describe('resolveRequestId', () => {
  it('generates a UUID and echoes it in the response header', () => {
    const { req, res, setHeader } = exchange();

    const id = resolveRequestId(req, res);

    expect(id).toMatch(UUID);
    expect(setHeader).toHaveBeenCalledWith('x-request-id', id);
  });

  it.each(['abc-123', 'gateway:7f3a.9', 'A'.repeat(128)])('accepts upstream id %j', (incoming) => {
    const { req, res, setHeader } = exchange(incoming);

    expect(resolveRequestId(req, res)).toBe(incoming);
    expect(setHeader).toHaveBeenCalledWith('x-request-id', incoming);
  });

  it.each([
    ['header injection', 'abc\r\nSet-Cookie: session=evil'],
    ['duplicated headers joined by Node', 'abc, def'],
    ['too long', 'A'.repeat(129)],
    ['empty', ''],
    ['json', '{"a":1}'],
  ])('replaces an unsafe upstream id (%s)', (_case, incoming) => {
    const { req, res } = exchange(incoming);

    expect(resolveRequestId(req, res)).toMatch(UUID);
  });
});

describe('isAcceptableRequestId', () => {
  it('rejects non-strings', () => {
    expect(isAcceptableRequestId(['a', 'b'])).toBe(false);
    expect(isAcceptableRequestId(42)).toBe(false);
    expect(isAcceptableRequestId(undefined)).toBe(false);
  });
});

describe('getRequestId', () => {
  it('returns string ids only', () => {
    expect(getRequestId({ id: 'abc' } as IncomingMessage)).toBe('abc');
    expect(getRequestId({ id: 7 } as unknown as IncomingMessage)).toBeUndefined();
  });
});
