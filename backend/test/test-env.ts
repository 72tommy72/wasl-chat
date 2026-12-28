/**
 * Connection settings of the integration and e2e suites.
 *
 * They use dedicated resources — the `chat_test` database and Redis database 1 — created by
 * docker-compose.yml. They are overridable only through TEST_* variables, so a DATABASE_URL
 * exported in the developer's shell can never point the tests at real data.
 */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://chat:chat@localhost:5432/chat_test';
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';

/** An S3-compatible endpoint for the object storage suites (docker-compose.yml: `s3`). */
export const TEST_S3_ENDPOINT = process.env.TEST_S3_ENDPOINT ?? 'http://127.0.0.1:9000';
