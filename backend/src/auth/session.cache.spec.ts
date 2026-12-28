import type { PinoLogger } from 'nestjs-pino';

import type { RedisService } from '../infrastructure/redis/redis.service';
import { SessionCache, type CachedSession } from './session.cache';

/** Failure paths only; the Lua behaviour is tested against real Redis (session-cache.int-spec). */
const session: CachedSession = {
  userId: 'u1',
  revoked: false,
  expiresAt: Date.now() + 60_000,
  userStatus: 'ACTIVE',
  role: 'USER',
};

function setup(options: { ready?: boolean; eval?: jest.Mock }) {
  const client = {
    eval: options.eval ?? jest.fn(() => Promise.resolve(['0', null])),
    on: jest.fn(),
    pipeline: jest.fn(() => ({
      eval: jest.fn(),
      exec: () => Promise.reject(new Error('down')),
    })),
  };
  const redis = { isReady: () => options.ready ?? true, client } as unknown as RedisService;
  const logger = { setContext: jest.fn(), debug: jest.fn(), warn: jest.fn() };
  return { cache: new SessionCache(redis, logger as unknown as PinoLogger), client, logger };
}

describe('SessionCache failure handling', () => {
  it('falls back to the database when Redis fails or is down', async () => {
    const failing = setup({ eval: jest.fn(() => Promise.reject(new Error('timeout'))) });
    await expect(failing.cache.getOrLoad('s1', () => Promise.resolve(session))).resolves.toEqual(
      session,
    );

    const down = setup({ ready: false });
    await expect(down.cache.getOrLoad('s1', () => Promise.resolve(session))).resolves.toEqual(
      session,
    );
    expect(down.client.eval).not.toHaveBeenCalled();
  });

  it('treats corrupt entries as a miss', async () => {
    const { cache } = setup({ eval: jest.fn(() => Promise.resolve(['0', '{"userId":1}'])) });
    const load = jest.fn(() => Promise.resolve(session));
    await expect(cache.getOrLoad('s1', load)).resolves.toEqual(session);
    expect(load).toHaveBeenCalled();
  });

  it('survives failed invalidations and keeps them for replay', async () => {
    const failing = setup({});
    await expect(failing.cache.invalidate(['a'])).resolves.toBeUndefined();
    expect(failing.logger.warn).toHaveBeenCalled();
    // Replayed when Redis is ready again (the 'ready' listener).
    expect(failing.client.on).toHaveBeenCalledWith('ready', expect.any(Function));
  });
});
