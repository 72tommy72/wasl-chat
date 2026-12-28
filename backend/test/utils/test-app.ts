import type { INestApplicationContext, Type } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { PinoLogger } from 'nestjs-pino';
import type { DestinationStream } from 'pino';

import { AppModule } from '../../src/app.module';
import { APP_OPTIONS, configureApp } from '../../src/app.setup';
import type { EnvironmentVariables } from '../../src/config/env.validation';
import { RedisService } from '../../src/infrastructure/redis/redis.service';
import { setupSwagger } from '../../src/swagger';

export interface TestAppOptions {
  /** Extra controllers mounted on the root module (e.g. probes that throw on purpose). */
  controllers?: Type[];
  /** Provider overrides, e.g. pointing RedisService at an unreachable server. */
  override?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
}

/** Boots the real AppModule with the same options and HTTP pipeline as src/main.ts. */
export async function createTestApp(options: TestAppOptions = {}): Promise<NestExpressApplication> {
  let builder = Test.createTestingModule({
    imports: [AppModule],
    controllers: options.controllers ?? [],
  });
  if (options.override) {
    builder = options.override(builder);
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>(APP_OPTIONS);
  configureApp(app);
  setupSwagger(app);
  // Listening up front (on a random local port) lets supertest reuse the server; otherwise every
  // concurrent request calls listen() on the same server while the first call is still pending.
  await app.listen(0, '127.0.0.1');
  return app;
}

/**
 * Deletes every rate-limit counter. Suites that enable rate limits call it when they start and
 * when they finish: the counters live in the shared test Redis, and requests from 127.0.0.1 in
 * one suite would otherwise count against the next one, depending on the order Jest picks.
 */
export async function clearRateLimits(app: INestApplicationContext): Promise<void> {
  const redis = app.get(RedisService).client;
  const keys = await redis.keys('rl:*');
  if (keys.length > 0) await redis.del(...keys);
}

/** Collects JSON log lines written by pino. */
export class LogCapture implements DestinationStream {
  readonly lines: Record<string, unknown>[] = [];

  write(chunk: string): void {
    this.lines.push(JSON.parse(chunk) as Record<string, unknown>);
  }

  /** pino-http writes the request line on 'finish', which can land just after the client resolves. */
  async waitFor(
    predicate: (line: Record<string, unknown>) => boolean,
    timeoutMs = 1_000,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const match = this.lines.find(predicate);
      if (match !== undefined) return match;
      if (Date.now() > deadline) throw new Error('Expected log line was not written');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

/** A ConfigService stand-in holding only the given values (process.env is ignored). */
export function configWith(
  values: Partial<EnvironmentVariables>,
): ConfigService<EnvironmentVariables, true> {
  return {
    get: (key: keyof EnvironmentVariables) => values[key],
  } as unknown as ConfigService<EnvironmentVariables, true>;
}

export interface FakeLogger {
  setContext: jest.Mock;
  trace: jest.Mock;
  debug: jest.Mock;
  info: jest.Mock;
  warn: jest.Mock;
  error: jest.Mock;
  fatal: jest.Mock;
}

export function fakeLogger(): FakeLogger & PinoLogger {
  const logger: FakeLogger = {
    setContext: jest.fn(),
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    fatal: jest.fn(),
  };
  return logger as FakeLogger & PinoLogger;
}
