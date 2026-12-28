import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import { PinoLogger } from 'nestjs-pino';

import type { EnvironmentVariables } from '../../config/env.validation';
import { SERVICE_NAME } from '../../common/logging/http-logger';

const CONNECT_TIMEOUT_MS = 5_000;
const DISCONNECT_TIMEOUT_MS = 500;
const MAX_RECONNECT_DELAY_MS = 5_000;

/**
 * Owns the shared Redis connection and its lifecycle. Features use `client` directly; this class
 * deliberately does not wrap ioredis commands.
 *
 * Failure policy: Redis backs presence, caching and rate limiting, which must degrade rather than
 * take the API down. So, unlike PostgreSQL, an unreachable Redis does not prevent startup, and
 * commands fail fast while disconnected (no offline queue) instead of piling up in memory.
 * BullMQ and the Socket.IO adapter will use their own connections with their own settings.
 */
@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  readonly client: Redis;
  private connectionErrorLogged = false;

  constructor(
    config: ConfigService<EnvironmentVariables, true>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(RedisService.name);
    this.client = new Redis(config.get('REDIS_URL', { infer: true }), {
      connectionName: SERVICE_NAME,
      lazyConnect: true,
      connectTimeout: CONNECT_TIMEOUT_MS,
      // On disconnect ioredis waits this long for the socket to close before destroying it, even
      // when the socket is already gone (e.g. during an outage). Keeps shutdown fast.
      disconnectTimeout: DISCONNECT_TIMEOUT_MS,
      enableOfflineQueue: false,
      // A command caught by a disconnect is retried once, not the ioredis default of 20 times.
      maxRetriesPerRequest: 1,
      // Reconnect forever with capped linear backoff: 200ms, 400ms, ... up to 5s between attempts.
      retryStrategy: (attempt: number) => Math.min(attempt * 200, MAX_RECONNECT_DELAY_MS),
    });

    this.client.on('ready', () => {
      this.logger.info(
        this.connectionErrorLogged ? 'Redis connection recovered' : 'Redis connection ready',
      );
      this.connectionErrorLogged = false;
    });
    // Without an 'error' listener ioredis prints every failed attempt to stderr.
    // Log only the first error of an outage, not one line per reconnect attempt.
    this.client.on('error', (error: Error) => {
      if (!this.connectionErrorLogged) {
        this.connectionErrorLogged = true;
        this.logger.warn({ err: error }, 'Redis connection error; reconnecting in the background');
      }
    });
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.client.connect();
    } catch {
      // Already logged by the 'error' listener; ioredis keeps retrying on its own.
      this.logger.warn('Redis is unreachable at startup; continuing in degraded mode');
    }
  }

  /** Closed after the HTTP server and the gateway, like the database (see PrismaService). */
  async onApplicationShutdown(): Promise<void> {
    if (this.client.status === 'ready') {
      await this.client.quit(); // waits for pending replies, then closes
    } else {
      this.client.disconnect(); // also stops the reconnect loop
    }
    this.logger.info('Redis connection closed');
  }

  isReady(): boolean {
    return this.client.status === 'ready';
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }
}
