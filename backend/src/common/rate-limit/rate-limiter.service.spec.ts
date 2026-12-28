import type { PinoLogger } from 'nestjs-pino';

import type { RedisService } from '../../infrastructure/redis/redis.service';
import { RateLimiterService } from './rate-limiter.service';

const rule = { name: 'test', limit: 3, windowSeconds: 60 };

function createLimiter(
  redis: Partial<{ ready: boolean; eval: jest.Mock; get: jest.Mock; pttl: jest.Mock }>,
) {
  const logger = { setContext: jest.fn(), warn: jest.fn() };
  const redisService = {
    isReady: () => redis.ready ?? false,
    client: {
      eval: redis.eval ?? jest.fn(),
      get: redis.get ?? jest.fn(),
      pttl: redis.pttl ?? jest.fn(),
    },
  } as unknown as RedisService;
  return { limiter: new RateLimiterService(redisService, logger as unknown as PinoLogger), logger };
}

describe('RateLimiterService', () => {
  describe('with Redis', () => {
    it('allows until the count exceeds the limit, then reports the window remainder', async () => {
      const counts = [1, 2, 3, 4];
      const evalMock = jest.fn(() => Promise.resolve([counts.shift(), 42_500]));
      const { limiter } = createLimiter({ ready: true, eval: evalMock });

      const decisions = [];
      for (let i = 0; i < 4; i++) decisions.push(await limiter.consume(rule, 'subject'));

      expect(decisions.map((d) => d.allowed)).toEqual([true, true, true, false]);
      expect(decisions[2]?.remaining).toBe(0);
      expect(decisions[3]?.retryAfterSeconds).toBe(43);
      expect(evalMock).toHaveBeenCalledWith(expect.any(String), 1, 'rl:test:subject', '60000');
    });

    it('falls back to memory when Redis errors, and logs it once', async () => {
      const evalMock = jest.fn(() => Promise.reject(new Error('connection lost')));
      const { limiter, logger } = createLimiter({ ready: true, eval: evalMock });

      for (let i = 0; i < 3; i++)
        await expect(limiter.consume(rule, 's')).resolves.toMatchObject({ allowed: true });
      await expect(limiter.consume(rule, 's')).resolves.toMatchObject({ allowed: false });
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('peeks without counting: blocked once the limit is reached', async () => {
      const get = jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('2')
        .mockResolvedValueOnce('3');
      const pttl = jest.fn().mockResolvedValue(30_000);
      const evalMock = jest.fn();
      const { limiter } = createLimiter({ ready: true, get, pttl, eval: evalMock });

      await expect(limiter.peek(rule, 's')).resolves.toMatchObject({ allowed: true, remaining: 3 });
      await expect(limiter.peek(rule, 's')).resolves.toMatchObject({ allowed: true, remaining: 1 });
      await expect(limiter.peek(rule, 's')).resolves.toEqual({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 30,
      });
      expect(evalMock).not.toHaveBeenCalled();
      expect(get).toHaveBeenCalledWith('rl:test:s');
    });

    it('treats an unexpected script reply as a Redis failure', async () => {
      const { limiter } = createLimiter({
        ready: true,
        eval: jest.fn(() => Promise.resolve('nonsense')),
      });
      await expect(limiter.consume(rule, 's')).resolves.toMatchObject({ allowed: true });
    });
  });

  describe('without Redis (in-memory fallback)', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('enforces the limit per subject and resets after the window', async () => {
      const { limiter } = createLimiter({ ready: false });

      for (let i = 0; i < 3; i++) await limiter.consume(rule, 'a');
      await expect(limiter.consume(rule, 'a')).resolves.toMatchObject({
        allowed: false,
        retryAfterSeconds: 60,
      });
      await expect(limiter.consume(rule, 'b')).resolves.toMatchObject({ allowed: true });

      jest.advanceTimersByTime(60_000);
      await expect(limiter.consume(rule, 'a')).resolves.toMatchObject({
        allowed: true,
        remaining: 2,
      });
    });

    it('peeks at the in-memory counters too, so failure limits survive a Redis outage', async () => {
      const { limiter } = createLimiter({ ready: false });
      await expect(limiter.peek(rule, 'x')).resolves.toMatchObject({ allowed: true });
      for (let i = 0; i < 3; i++) await limiter.consume(rule, 'x');
      await expect(limiter.peek(rule, 'x')).resolves.toMatchObject({
        allowed: false,
        retryAfterSeconds: 60,
      });
      // Peeking never counts.
      await expect(limiter.peek(rule, 'x')).resolves.toMatchObject({ remaining: 0 });
      jest.advanceTimersByTime(60_000);
      await expect(limiter.peek(rule, 'x')).resolves.toMatchObject({ allowed: true, remaining: 3 });
    });

    it('peeks from memory when Redis fails mid-call', async () => {
      const { limiter, logger } = createLimiter({
        ready: true,
        get: jest.fn(() => Promise.reject(new Error('timeout'))),
        pttl: jest.fn(() => Promise.reject(new Error('timeout'))),
      });
      await expect(limiter.peek(rule, 'y')).resolves.toMatchObject({ allowed: true });
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('bounds its memory: at most 10,000 subjects, oldest dropped first', async () => {
      const { limiter } = createLimiter({ ready: false });
      for (let i = 0; i < 10_001; i++) await limiter.consume(rule, `subject-${String(i)}`);
      const memory = (limiter as unknown as { memory: Map<string, unknown> }).memory;
      expect(memory.size).toBeLessThanOrEqual(10_000);
      expect(memory.has('rl:test:subject-0')).toBe(false);
      expect(memory.has('rl:test:subject-10000')).toBe(true);
    });
  });
});
