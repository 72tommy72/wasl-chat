import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import type { UserRole, UserStatus } from '../generated/prisma/client';
import { RedisService } from '../infrastructure/redis/redis.service';

export interface CachedSession {
  userId: string;
  revoked: boolean;
  /** Epoch milliseconds. */
  expiresAt: number;
  userStatus: UserStatus;
  role: UserRole;
}

/**
 * Cache-aside for the session lookup that every authenticated request performs.
 *
 * - Key: `auth:session:<sessionId>` → JSON of {@link CachedSession}, plus a generation counter
 *   `auth:session:<sessionId>:gen`.
 * - TTL: 30 s.
 * - Invalidation (logout, revocation, password change, suspension) bumps the generation and
 *   deletes the entry. A reader that loaded the session before the revocation committed fills
 *   the cache only if the generation is unchanged (atomic in Lua), so a concurrent request can
 *   never put a just-revoked session back as active. Invalidations that fail while Redis is down
 *   are replayed on reconnect.
 * - Failure: any Redis error falls back to the database. Auth never depends on Redis being up.
 * - Negative results (unknown session) are not cached.
 */
@Injectable()
export class SessionCache {
  static readonly TTL_SECONDS = 30;
  private readonly pending = new Set<string>();

  constructor(
    private readonly redis: RedisService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(SessionCache.name);
    this.redis.client.on('ready', () => {
      void this.replayPending();
    });
  }

  async getOrLoad(
    sessionId: string,
    load: () => Promise<CachedSession | null>,
  ): Promise<CachedSession | null> {
    const keys = [generationKey(sessionId), cacheKey(sessionId)];
    let generation: string | null = null;
    if (this.redis.isReady()) {
      try {
        const [gen, raw] = (await this.redis.client.eval(READ_SCRIPT, 2, ...keys)) as [
          string,
          string | null,
        ];
        const hit = parse(raw);
        if (hit !== null) return hit;
        generation = gen;
      } catch (error: unknown) {
        this.logger.debug({ err: error }, 'Session cache read failed; using the database');
      }
    }
    const loaded = await load();
    if (loaded !== null && generation !== null && this.redis.isReady()) {
      try {
        await this.redis.client.eval(
          FILL_SCRIPT,
          2,
          ...keys,
          generation,
          JSON.stringify(loaded),
          String(SessionCache.TTL_SECONDS * 1000),
        );
      } catch (error: unknown) {
        this.logger.debug({ err: error }, 'Session cache write failed');
      }
    }
    return loaded;
  }

  async invalidate(sessionIds: string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    if (!this.redis.isReady()) {
      for (const id of sessionIds) this.pending.add(id);
      return;
    }
    try {
      const pipeline = this.redis.client.pipeline();
      for (const id of sessionIds) {
        pipeline.eval(
          INVALIDATE_SCRIPT,
          2,
          generationKey(id),
          cacheKey(id),
          String(GENERATION_TTL_MS),
        );
      }
      const results = (await pipeline.exec()) ?? [];
      const failed = results.some(([error]) => error !== null);
      if (failed) throw new Error('Session cache invalidation partially failed');
    } catch (error: unknown) {
      for (const id of sessionIds) this.pending.add(id);
      this.logger.warn(
        { err: error, sessions: sessionIds.length },
        'Session cache invalidation failed; retried when Redis is back',
      );
    }
  }

  private async replayPending(): Promise<void> {
    const ids = [...this.pending];
    this.pending.clear();
    await this.invalidate(ids);
  }
}

const GENERATION_TTL_MS = 24 * 60 * 60 * 1000;

const READ_SCRIPT = `
return { redis.call('GET', KEYS[1]) or '0', redis.call('GET', KEYS[2]) }
`;

const FILL_SCRIPT = `
if (redis.call('GET', KEYS[1]) or '0') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 1
`;

const INVALIDATE_SCRIPT = `
redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[1])
redis.call('DEL', KEYS[2])
return 1
`;

function cacheKey(sessionId: string): string {
  return `auth:session:${sessionId}`;
}

function generationKey(sessionId: string): string {
  return `auth:session:${sessionId}:gen`;
}

function parse(raw: string | null): CachedSession | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<CachedSession>;
    if (
      typeof value.userId === 'string' &&
      typeof value.revoked === 'boolean' &&
      typeof value.expiresAt === 'number' &&
      typeof value.userStatus === 'string' &&
      typeof value.role === 'string'
    ) {
      return value as CachedSession;
    }
  } catch {
    // Corrupt entry: treat as a miss.
  }
  return null;
}
