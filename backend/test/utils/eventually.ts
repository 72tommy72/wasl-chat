/** Polls `probe` until it returns something other than null (background work, events, jobs). */
export async function eventually<T>(probe: () => Promise<T | null>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('Condition not met in time');
    await new Promise((done) => setTimeout(done, 25));
  }
}

/** The session id (`sid` claim) of an access token. */
export function sessionIdOf(user: { accessToken: string }): string {
  const payload = user.accessToken.split('.')[1] ?? '';
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sid: string };
  return claims.sid;
}
