/**
 * Environment for the integration and e2e suites (Jest `setupFiles`, runs before any import).
 * AppModule also skips the .env file when NODE_ENV=test.
 */
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './test-env';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.REDIS_URL = TEST_REDIS_URL;
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL ?? 'silent';
process.env.LOG_FORMAT = 'json';
process.env.SWAGGER_ENABLED = 'true';
process.env.CORS_ORIGINS = 'http://allowed.example';
process.env.JWT_ACCESS_SECRET = 'test-secret-that-is-at-least-32-characters-long';
process.env.MAIL_TRANSPORT = 'memory';
process.env.PUSH_TRANSPORT = 'memory';
process.env.WEB_APP_URL = 'http://app.test';
// Suites share one client IP; rate limiting is exercised by its own e2e suite.
process.env.RATE_LIMIT_ENABLED = 'false';
process.env.STORAGE_LOCAL_DIR = process.env.TEST_STORAGE_DIR ?? './.test-storage';
process.env.QUEUE_WORKERS_ENABLED = 'true';
