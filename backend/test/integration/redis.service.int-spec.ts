import { RedisService } from '../../src/infrastructure/redis/redis.service';
import { configWith, fakeLogger } from '../utils/test-app';

const TEST_REDIS_URL = process.env.REDIS_URL ?? '';
const UNREACHABLE_REDIS_URL = 'redis://127.0.0.1:1';

function createService(redisUrl: string) {
  const logger = fakeLogger();
  const service = new RedisService(configWith({ REDIS_URL: redisUrl }), logger);
  return { service, logger };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('RedisService (real Redis)', () => {
  describe('with a reachable server', () => {
    const { service, logger } = createService(TEST_REDIS_URL);

    beforeAll(async () => {
      await service.onModuleInit();
    });

    afterAll(async () => {
      await service.onApplicationShutdown();
    });

    it('is ready after init', () => {
      expect(service.isReady()).toBe(true);
      expect(logger.info).toHaveBeenCalledWith('Redis connection ready');
    });

    it('answers ping', async () => {
      await expect(service.ping()).resolves.toBeUndefined();
    });

    it('uses the database from the URL and names its connection', async () => {
      const expectedDb = new URL(TEST_REDIS_URL).pathname.slice(1) || '0';
      const info = await service.client.client('INFO');

      expect(info).toContain(`db=${expectedDb}`);
      await expect(service.client.client('GETNAME')).resolves.toBe('chat-backend');
    });
  });

  describe('with an unreachable server', () => {
    it('starts anyway (degraded), fails commands fast and logs the outage once', async () => {
      const { service, logger } = createService(UNREACHABLE_REDIS_URL);

      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(service.isReady()).toBe(false);

      const startedAt = Date.now();
      await expect(service.ping()).rejects.toThrow();
      expect(Date.now() - startedAt).toBeLessThan(100);

      // Let several reconnect attempts happen (200ms, 400ms, ...).
      await sleep(1_300);
      const connectionErrorLogs = logger.warn.mock.calls.filter(
        (call: unknown[]) => call[1] === 'Redis connection error; reconnecting in the background',
      );
      expect(connectionErrorLogs).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledWith(
        'Redis is unreachable at startup; continuing in degraded mode',
      );

      // Shutdown stops the reconnect loop: no further attempts are scheduled.
      const reconnects = jest.fn();
      service.client.on('reconnecting', reconnects);
      await service.onApplicationShutdown();
      await sleep(1_000);
      expect(reconnects).not.toHaveBeenCalled();
    }, 10_000);
  });

  it('closes a ready connection gracefully on shutdown', async () => {
    const { service } = createService(TEST_REDIS_URL);
    await service.onModuleInit();
    const ended = new Promise<void>((resolve) => service.client.once('end', resolve));

    await service.onApplicationShutdown();
    await ended;

    expect(service.client.status).toBe('end');
    expect(service.isReady()).toBe(false);
  });
});
