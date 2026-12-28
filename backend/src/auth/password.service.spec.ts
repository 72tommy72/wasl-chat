import { PASSWORD_HASH_PARAMS, PasswordService } from './password.service';

describe('PasswordService', () => {
  const passwords = new PasswordService();

  it('produces a PHC-formatted argon2id hash with the configured parameters', async () => {
    const hash = await passwords.hash('correct horse battery staple');

    expect(hash).toMatch(
      new RegExp(
        `^\\$argon2id\\$v=19\\$m=${String(PASSWORD_HASH_PARAMS.memory)},t=${String(PASSWORD_HASH_PARAMS.passes)},p=1\\$[A-Za-z0-9+/]{22}\\$[A-Za-z0-9+/]{43}$`,
      ),
    );
  });

  it('salts every hash', async () => {
    const [a, b] = await Promise.all([
      passwords.hash('same password'),
      passwords.hash('same password'),
    ]);
    expect(a).not.toBe(b);
  });

  it('verifies the right password and rejects others', async () => {
    const hash = await passwords.hash('correct horse battery staple');

    await expect(passwords.verify('correct horse battery staple', hash)).resolves.toBe(true);
    await expect(passwords.verify('Correct horse battery staple', hash)).resolves.toBe(false);
    await expect(passwords.verify('', hash)).resolves.toBe(false);
  });

  it('normalises Unicode (NFKC) so equivalent inputs match', async () => {
    // "ﬁ" (U+FB01 ligature) normalises to "fi" under NFKC.
    const hash = await passwords.hash('ﬁnancial-secret-1');
    await expect(passwords.verify('financial-secret-1', hash)).resolves.toBe(true);
  });

  it.each([
    '',
    'plaintext',
    '$2b$10$abcdefghijklmnopqrstuv', // bcrypt
    '$argon2id$v=19$m=999999999,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaA', // absurd memory cost
    '$argon2i$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaA', // not argon2id
  ])('treats malformed or unsupported stored hashes as a mismatch (%#)', async (stored) => {
    await expect(passwords.verify('anything', stored)).resolves.toBe(false);
  });

  it('flags hashes made with weaker parameters for rehashing', async () => {
    const current = await passwords.hash('password-1234');
    const weaker = current.replace(`m=${String(PASSWORD_HASH_PARAMS.memory)}`, 'm=4096');

    expect(passwords.needsRehash(current)).toBe(false);
    expect(passwords.needsRehash(weaker)).toBe(true);
    expect(passwords.needsRehash('garbage')).toBe(true);
  });

  it('spends real hashing work when verifying against the dummy hash', async () => {
    const startedAt = performance.now();
    await passwords.verifyAgainstDummy('whatever-password');
    // The dummy is hashed on first use, then verified: two argon2 computations.
    expect(performance.now() - startedAt).toBeGreaterThan(5);
  });
});
