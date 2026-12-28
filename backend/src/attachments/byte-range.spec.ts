import { ifRangeAllows, noneMatch, parseRange } from './byte-range';

describe('parseRange', () => {
  it.each([
    ['bytes=0-99', { start: 0, end: 99 }],
    ['bytes=100-', { start: 100, end: 999 }],
    ['bytes=-100', { start: 900, end: 999 }],
    ['bytes=-5000', { start: 0, end: 999 }],
    ['bytes=990-5000', { start: 990, end: 999 }],
    ['BYTES = 5 - 9', { start: 5, end: 9 }],
  ])('%s of 1000 bytes', (header, range) => {
    expect(parseRange(header, 1000)).toEqual(range);
  });

  it.each(['bytes=1000-', 'bytes=1000-1001', 'bytes=-0', 'bytes=50-10'])(
    'refuses %s as unsatisfiable',
    (header) => {
      expect(parseRange(header, 1000)).toBe('unsatisfiable');
    },
  );

  it.each([undefined, 'items=0-1', 'bytes=0-1,5-9', 'bytes=-', 'bytes=abc', ''])(
    'serves the whole file for %s',
    (header) => {
      expect(parseRange(header, 1000)).toBeNull();
    },
  );

  it('cannot satisfy any range of an empty file', () => {
    expect(parseRange('bytes=0-', 0)).toBe('unsatisfiable');
  });
});

describe('conditional headers', () => {
  const etag = '"abc"';

  it('If-None-Match matches the entity tag, a list, a weak form or *', () => {
    expect(noneMatch(undefined, etag)).toBe(false);
    expect(noneMatch('"abc"', etag)).toBe(true);
    expect(noneMatch('"x", W/"abc"', etag)).toBe(true);
    expect(noneMatch('*', etag)).toBe(true);
    expect(noneMatch('"other"', etag)).toBe(false);
  });

  it('If-Range allows a partial response only for the current entity tag', () => {
    expect(ifRangeAllows(undefined, etag)).toBe(true);
    expect(ifRangeAllows('"abc"', etag)).toBe(true);
    expect(ifRangeAllows('"stale"', etag)).toBe(false);
    expect(ifRangeAllows('Wed, 21 Oct 2026 07:28:00 GMT', etag)).toBe(false);
  });
});
