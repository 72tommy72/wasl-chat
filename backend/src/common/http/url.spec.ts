import { stripQueryString } from './url';

describe('stripQueryString', () => {
  it.each([
    ['/a/b', '/a/b'],
    ['/a/b?token=x', '/a/b'],
    ['/a/b#frag', '/a/b'],
    ['/a/b?x=1#frag', '/a/b'],
    ['/?x', '/'],
    ['', ''],
  ])('%j → %j', (input, expected) => {
    expect(stripQueryString(input)).toBe(expected);
  });
});
