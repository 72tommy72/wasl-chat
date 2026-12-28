import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { TimeoutError, withTimeout } from '../common/utils/with-timeout';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { RedisService } from '../infrastructure/redis/redis.service';
import type { DependencyHealth, Liveness, Readiness } from './health.types';

/** Probes are expected to answer in milliseconds; anything slower is reported as down. */
export const HEALTH_CHECK_TIMEOUT_MS = 2_000;

@Injectable()
export class HealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(HealthService.name);
  }

  /** Process-level only: never touches dependencies, so a DB outage cannot trigger restarts. */
  liveness(): Liveness {
    return {
      status: 'up',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  checkDatabase(): Promise<DependencyHealth> {
    return this.probe('database', () => this.prisma.ping());
  }

  async checkRedis(): Promise<DependencyHealth> {
    if (!this.redis.isReady()) {
      // Commands fail immediately while disconnected; the outage itself is logged by RedisService.
      return { status: 'down', latencyMs: 0, reason: 'unavailable' };
    }
    return this.probe('redis', () => this.redis.ping());
  }

  async readiness(): Promise<Readiness> {
    const [database, redis] = await Promise.all([this.checkDatabase(), this.checkRedis()]);
    const status =
      database.status === 'down' ? 'down' : redis.status === 'down' ? 'degraded' : 'up';
    return { status, checks: { database, redis } };
  }

  private async probe(
    dependency: string,
    operation: () => Promise<void>,
  ): Promise<DependencyHealth> {
    const startedAt = performance.now();
    try {
      await withTimeout(operation(), HEALTH_CHECK_TIMEOUT_MS);
      return { status: 'up', latencyMs: elapsedMs(startedAt) };
    } catch (error: unknown) {
      const reason = error instanceof TimeoutError ? 'timeout' : 'unavailable';
      this.logger.warn({ err: error, dependency, reason }, 'Health check failed');
      return { status: 'down', latencyMs: elapsedMs(startedAt), reason };
    }
  }
}

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}
