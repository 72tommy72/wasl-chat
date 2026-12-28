import { directKeyOf, hasRole, peerFromDirectKey } from './conversation-access.service';

describe('conversation access helpers', () => {
  const a = '0190a2b6-0000-7000-8000-00000000000a';
  const b = '0190a2b6-0000-7000-8000-00000000000b';

  it('orders roles OWNER > ADMIN > MEMBER', () => {
    expect(hasRole('OWNER', 'ADMIN')).toBe(true);
    expect(hasRole('ADMIN', 'ADMIN')).toBe(true);
    expect(hasRole('MEMBER', 'ADMIN')).toBe(false);
    expect(hasRole('ADMIN', 'OWNER')).toBe(false);
    expect(hasRole('MEMBER', 'MEMBER')).toBe(true);
  });

  it('builds the same direct key whoever starts the conversation', () => {
    expect(directKeyOf(a, b)).toBe(`${a}:${b}`);
    expect(directKeyOf(b, a)).toBe(`${a}:${b}`);
  });

  it('finds the other participant from the direct key', () => {
    const key = directKeyOf(a, b);
    expect(peerFromDirectKey(key, a)).toBe(b);
    expect(peerFromDirectKey(key, b)).toBe(a);
    expect(peerFromDirectKey(null, a)).toBeNull();
  });
});
