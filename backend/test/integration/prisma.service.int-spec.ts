import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { configWith, fakeLogger } from '../utils/test-app';

const TEST_DATABASE_URL = process.env.DATABASE_URL ?? '';

function createService(databaseUrl: string, poolSize?: number) {
  const logger = fakeLogger();
  const service = new PrismaService(
    configWith({
      DATABASE_URL: databaseUrl,
      ...(poolSize === undefined ? {} : { DATABASE_POOL_SIZE: poolSize }),
    }),
    logger,
  );
  return { service, logger };
}

function withPassword(url: string, password: string): string {
  const parsed = new URL(url);
  parsed.password = password;
  return parsed.toString();
}

describe('PrismaService (real PostgreSQL)', () => {
  describe('with a reachable database', () => {
    const { service, logger } = createService(TEST_DATABASE_URL);

    beforeAll(async () => {
      await service.onModuleInit();
    });

    afterAll(async () => {
      await service.onApplicationShutdown();
    });

    it('connects on init and logs it', () => {
      expect(logger.info).toHaveBeenCalledWith('Database connection established');
    });

    it('answers ping', async () => {
      await expect(service.ping()).resolves.toBeUndefined();
    });

    it('stores the instants it is given, whatever the server time zone', async () => {
      // The driver adapter sends UTC wall-clock time without an offset; a non-UTC session
      // time zone would shift every stored timestamp (seen with a server in Africa/Cairo).
      const [zone] = await service.$queryRaw<
        { tz: string }[]
      >`SELECT current_setting('TimeZone') AS tz`;
      expect(zone?.tz).toBe('UTC');
      const now = new Date();
      const [row] = await service.$queryRaw<{ drift: number }[]>`
        SELECT abs(extract(epoch FROM (${now}::timestamptz - now())))::float AS drift`;
      expect(row?.drift).toBeLessThan(5);
    });

    it('bounds every statement with a server-side timeout', async () => {
      const [row] = await service.$queryRaw<{ timeout: string }[]>`
        SELECT current_setting('statement_timeout') AS timeout`;
      expect(row?.timeout).toBe('15s');
    });

    it('is connected to the dedicated test database', async () => {
      const [row] = await service.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
      expect(row?.db).toBe(new URL(TEST_DATABASE_URL).pathname.slice(1));
    });

    it('identifies its connections in pg_stat_activity', async () => {
      const [row] = await service.$queryRaw<{ name: string }[]>`
        SELECT application_name AS name FROM pg_stat_activity WHERE pid = pg_backend_pid()`;
      expect(row?.name).toBe('chat-backend');
    });
  });

  it('never opens more connections than DATABASE_POOL_SIZE; the rest wait', async () => {
    const { service } = createService(TEST_DATABASE_URL, 3);
    try {
      // Promise.all starts them (Prisma queries are lazy until awaited).
      const queries = Promise.all(
        Array.from({ length: 8 }, () => service.$queryRaw`SELECT pg_sleep(0.3)::text`),
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      const busy = service.poolStats();
      expect(busy).toMatchObject({ max: 3, total: 3 });
      expect(busy.waiting).toBeGreaterThan(0);
      await queries;
      expect(service.poolStats()).toMatchObject({ total: 3, idle: 3, waiting: 0 });
    } finally {
      await service.onApplicationShutdown();
    }
  });

  it('fails fast on init when the database is unreachable', async () => {
    const unreachable = new URL(TEST_DATABASE_URL);
    unreachable.port = '1';
    const { service, logger } = createService(unreachable.toString());
    const startedAt = Date.now();

    await expect(service.onModuleInit()).rejects.toThrow();

    expect(Date.now() - startedAt).toBeLessThan(6_000);
    expect(logger.fatal).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) as unknown }),
      'Database is unreachable; refusing to start',
    );
    await service.onApplicationShutdown();
  }, 10_000);

  it('does not leak the password when authentication fails', async () => {
    const wrongPassword = 'definitely-not-the-password-42';
    const { service } = createService(withPassword(TEST_DATABASE_URL, wrongPassword));

    const error: unknown = await service.onModuleInit().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(wrongPassword);
    await service.onApplicationShutdown();
  }, 10_000);
});
