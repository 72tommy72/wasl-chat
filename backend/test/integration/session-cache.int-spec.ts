import { SessionCache, type CachedSession } from '../../src/auth/session.cache';
import { RedisService } from '../../src/infrastructure/redis/redis.service';
import { configWith, fakeLogger } from '../utils/test-app';

const session = (revoked: boolean): CachedSession => ({
  userId: 'u1',
  revoked,
  expiresAt: Date.now() + 60_000,
  userStatus: 'ACTIVE',
  role: 'USER',
});

describe('SessionCache (real Redis)', () => {
  const redis = new RedisService(
    configWith({ REDIS_URL: process.env.REDIS_URL ?? '' }),
    fakeLogger(),
  );
  const cache = new SessionCache(redis, fakeLogger());
  const id = () => `spec-${String(Date.now())}-${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    await redis.onModuleInit();
  });

  afterAll(async () => {
    await redis.onApplicationShutdown();
  });

  it('caches loaded sessions with a TTL', async () => {
    const sessionId = id();
    const load = jest.fn(() => Promise.resolve(session(false)));
    await cache.getOrLoad(sessionId, load);
    await cache.getOrLoad(sessionId, load);
    expect(load).toHaveBeenCalledTimes(1);
    const ttl = await redis.client.pttl(`auth:session:${sessionId}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(SessionCache.TTL_SECONDS * 1000);
  });

  it('invalidation forces the next read to the database', async () => {
    const sessionId = id();
    await cache.getOrLoad(sessionId, () => Promise.resolve(session(false)));
    await cache.invalidate([sessionId]);
    const revoked = await cache.getOrLoad(sessionId, () => Promise.resolve(session(true)));
    expect(revoked?.revoked).toBe(true);
  });

  it('never caches a session read before a concurrent revocation', async () => {
    const sessionId = id();
    // A request reads the session; logout commits and invalidates while it is loading.
    const stale = await cache.getOrLoad(sessionId, async () => {
      await cache.invalidate([sessionId]);
      return session(false);
    });
    expect(stale?.revoked).toBe(false); // that one request was already in flight

    // The stale "active" copy was not written: the next request sees the revocation.
    const next = await cache.getOrLoad(sessionId, () => Promise.resolve(session(true)));
    expect(next?.revoked).toBe(true);
  });
});
