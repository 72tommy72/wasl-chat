import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PinoLogger } from 'nestjs-pino';
import { Pool } from 'pg';

import type { EnvironmentVariables } from '../../config/env.validation';
import { SERVICE_NAME } from '../../common/logging/http-logger';
import { PrismaClient } from '../../generated/prisma/client';

/**
 * Without a timeout, node-postgres waits forever for a connection (its default is 0), which turns
 * a network partition into requests that hang instead of failing.
 */
const CONNECTION_TIMEOUT_MS = 5_000;

/** Upper bound for any single SQL statement issued by the application. */
export const STATEMENT_TIMEOUT_MS = 15_000;

export interface PoolStats {
  /** Connections open (idle + in use). */
  total: number;
  idle: number;
  /** Queries waiting for a free connection: above zero for long, the pool is too small. */
  waiting: number;
  max: number;
}

/**
 * The application's database client. Features inject this directly; there is intentionally no
 * repository layer wrapping Prisma (see docs/adr/0002-prisma-with-pg-driver-adapter.md).
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  /** The node-postgres pool, created here so its size is ours and its state can be measured. */
  private readonly pool: Pool;

  constructor(
    config: ConfigService<EnvironmentVariables, true>,
    private readonly logger: PinoLogger,
  ) {
    const connectionString = config.get('DATABASE_URL', { infer: true });
    // A PgBouncer pool (Neon's -pooler host, for one) rejects extra startup parameters such as
    // statement_timeout, so the session options are only sent on a direct connection.
    const pooled = connectionString.includes('-pooler');
    const pool = new Pool({
      connectionString,
      max: config.get('DATABASE_POOL_SIZE', { infer: true }),
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      // Shows up in pg_stat_activity, which makes connections attributable during incidents.
      application_name: SERVICE_NAME,
      // The driver adapter sends timestamps as UTC wall-clock time without an offset, which
      // PostgreSQL reads in the session time zone. Pinning the session to UTC keeps stored
      // instants correct whatever the server's default (verified against a non-UTC server).
      // statement_timeout: a runaway query (bad plan, lock pile-up) fails after 15 s instead
      // of holding a pooled connection forever; request handlers never need that long.
      ...(pooled
        ? {}
        : { options: `-c TimeZone=UTC -c statement_timeout=${String(STATEMENT_TIMEOUT_MS)}` }),
    });
    super({
      adapter: new PrismaPg(pool, {
        disposeExternalPool: true,
        // An idle connection dropped by the server (restart, failover): logged, then replaced on
        // the next checkout.
        onPoolError: (error: Error) => {
          logger.warn({ err: error }, 'Idle database connection failed');
        },
      }),
    });
    this.pool = pool;
    this.logger.setContext(PrismaService.name);
  }

  /**
   * PostgreSQL is a hard dependency: without it the service cannot do anything useful, so boot
   * fails fast (and visibly) instead of starting and failing every request.
   */
  async onModuleInit(): Promise<void> {
    try {
      await this.ping();
      this.logger.info('Database connection established');
    } catch (error: unknown) {
      this.logger.fatal({ err: error }, 'Database is unreachable; refusing to start');
      throw error;
    }
  }

  /**
   * Closed in the last shutdown phase, not in `onModuleDestroy`: Nest runs every
   * `onModuleDestroy` before it stops the HTTP server and the WebSocket gateway, so requests
   * still in flight, socket disconnect handlers and jobs being finished would otherwise find the
   * pool already closed. `onApplicationShutdown` runs after them, dependencies last.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
    this.logger.info('Database connection closed');
  }

  poolStats(): PoolStats {
    return {
      total: this.pool.totalCount,
      idle: this.pool.idleCount,
      waiting: this.pool.waitingCount,
      max: this.pool.options.max,
    };
  }

  /** Cheapest possible round trip; used by startup and health checks. */
  async ping(): Promise<void> {
    await this.$queryRaw`SELECT 1`;
  }
}
