import type { PinoLogger } from 'nestjs-pino';

import type { PrismaService } from '../infrastructure/prisma/prisma.service';
import type { RedisService } from '../infrastructure/redis/redis.service';
import { HEALTH_CHECK_TIMEOUT_MS, HealthService } from './health.service';

function setup() {
  const prisma = { ping: jest.fn<Promise<void>, []>().mockResolvedValue(undefined) };
  const redis = {
    isReady: jest.fn<boolean, []>().mockReturnValue(true),
    ping: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
  };
  const logger = { setContext: jest.fn(), warn: jest.fn() };
  const service = new HealthService(
    prisma as unknown as PrismaService,
    redis as unknown as RedisService,
    logger as unknown as PinoLogger,
  );
  return { service, prisma, redis, logger };
}

describe('HealthService', () => {
  describe('liveness', () => {
    it('reports up without touching any dependency', () => {
      const { service, prisma, redis } = setup();

      expect(service.liveness()).toEqual({
        status: 'up',
        uptimeSeconds: expect.any(Number) as number,
        timestamp: expect.any(String) as string,
      });
      expect(prisma.ping).not.toHaveBeenCalled();
      expect(redis.ping).not.toHaveBeenCalled();
    });
  });

  describe('checkDatabase', () => {
    it('reports up with the measured latency', async () => {
      const { service } = setup();

      await expect(service.checkDatabase()).resolves.toEqual({
        status: 'up',
        latencyMs: expect.any(Number) as number,
      });
    });

    it('reports down/unavailable and logs the cause when the query fails', async () => {
      const { service, prisma, logger } = setup();
      const cause = new Error('password authentication failed for user "chat"');
      prisma.ping.mockRejectedValue(cause);

      const result = await service.checkDatabase();

      expect(result).toEqual({
        status: 'down',
        latencyMs: expect.any(Number) as number,
        reason: 'unavailable',
      });
      // The cause is logged, never returned: health endpoints are public.
      expect(JSON.stringify(result)).not.toContain('password');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: cause, dependency: 'database', reason: 'unavailable' }),
        'Health check failed',
      );
    });

    it('reports down/timeout when the query hangs', async () => {
      jest.useFakeTimers();
      try {
        const { service, prisma } = setup();
        prisma.ping.mockReturnValue(new Promise<void>(() => undefined));

        const pending = service.checkDatabase();
        await jest.advanceTimersByTimeAsync(HEALTH_CHECK_TIMEOUT_MS);

        await expect(pending).resolves.toMatchObject({ status: 'down', reason: 'timeout' });
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('checkRedis', () => {
    it('reports down immediately, without sending PING, while disconnected', async () => {
      const { service, redis } = setup();
      redis.isReady.mockReturnValue(false);

      await expect(service.checkRedis()).resolves.toEqual({
        status: 'down',
        latencyMs: 0,
        reason: 'unavailable',
      });
      expect(redis.ping).not.toHaveBeenCalled();
    });

    it('reports down when PING fails', async () => {
      const { service, redis } = setup();
      redis.ping.mockRejectedValue(new Error('Connection is closed.'));

      await expect(service.checkRedis()).resolves.toMatchObject({
        status: 'down',
        reason: 'unavailable',
      });
    });
  });

  describe('readiness', () => {
    it('is up when both dependencies are up', async () => {
      const { service } = setup();

      await expect(service.readiness()).resolves.toMatchObject({
        status: 'up',
        checks: { database: { status: 'up' }, redis: { status: 'up' } },
      });
    });

    it('is degraded (still serving) when only Redis is down', async () => {
      const { service, redis } = setup();
      redis.isReady.mockReturnValue(false);

      await expect(service.readiness()).resolves.toMatchObject({
        status: 'degraded',
        checks: { database: { status: 'up' }, redis: { status: 'down' } },
      });
    });

    it('is down when the database is down, whatever Redis says', async () => {
      const { service, prisma, redis } = setup();
      prisma.ping.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(service.readiness()).resolves.toMatchObject({ status: 'down' });

      redis.isReady.mockReturnValue(false);
      await expect(service.readiness()).resolves.toMatchObject({ status: 'down' });
    });
  });
});
