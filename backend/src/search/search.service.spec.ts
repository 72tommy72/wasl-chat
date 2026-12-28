import { likePattern } from './search.service';

describe('likePattern', () => {
  it('escapes LIKE wildcards and the escape character', () => {
    expect(likePattern('50%_off', 'contains')).toBe('%50\\%\\_off%');
    expect(likePattern('a\\b', 'prefix')).toBe('a\\\\b%');
    expect(likePattern('مرحبا', 'contains')).toBe('%مرحبا%');
  });
});
