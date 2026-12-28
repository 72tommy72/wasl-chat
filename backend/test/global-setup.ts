import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { Redis } from 'ioredis';

import { TEST_DATABASE_URL, TEST_REDIS_URL } from './test-env';

/**
 * Jest `globalSetup` of the integration and e2e suites:
 * - brings the test database schema up to date with `prisma migrate deploy` (idempotent, applies
 *   only pending migrations), so the tests run against exactly what production would get;
 * - empties the test Redis database, so no job, cache entry or presence left by an earlier run
 *   leaks into this one.
 */
export default async function globalSetup(): Promise<void> {
  const prismaCli = join(__dirname, '..', 'node_modules', 'prisma', 'build', 'index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  const redis = new Redis(TEST_REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    await redis.flushdb();
  } catch {
    // Redis-dependent suites report the problem themselves (degraded mode is also tested).
  } finally {
    redis.disconnect();
  }
}
