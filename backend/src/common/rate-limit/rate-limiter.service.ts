import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { RedisService } from '../../infrastructure/redis/redis.service';

export interface RateLimitRule {
  /** Stable name, part of the Redis key (e.g. `auth:login:ip`). */
  name: string;
  limit: number;
  windowSeconds: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Atomic fixed-window counter: INCR and set the expiry on the first hit, return count + TTL.
 * One round trip, no race between INCR and PEXPIRE.
 */
const FIXED_WINDOW_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
return { count, ttl }
`;

const MAX_MEMORY_KEYS = 10_000;

/**
 * Rate limiting backed by Redis, so limits hold across all API instances.
 *
 * Failure behaviour: if Redis is unavailable, counting falls back to this process's memory.
 * Limits then apply per instance (weaker, but still protective) instead of failing open, and
 * requests are never rejected merely because Redis is down.
 */
@Injectable()
export class RateLimiterService {
  private readonly memory = new Map<string, { count: number; resetAt: number }>();
  private fallbackLogged = false;

  constructor(
    private readonly redis: RedisService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(RateLimiterService.name);
  }

  async consume(rule: RateLimitRule, subject: string): Promise<RateLimitDecision> {
    const key = `rl:${rule.name}:${subject}`;
    const windowMs = rule.windowSeconds * 1000;

    if (this.redis.isReady()) {
      try {
        const reply = await this.redis.client.eval(FIXED_WINDOW_SCRIPT, 1, key, String(windowMs));
        const [count, ttlMs] = parseReply(reply);
        this.fallbackLogged = false;
        return decide(rule.limit, count, ttlMs > 0 ? ttlMs : windowMs);
      } catch (error: unknown) {
        this.logFallback(error);
      }
    } else {
      this.logFallback(undefined);
    }
    return this.consumeInMemory(key, rule.limit, windowMs);
  }

  /** The current state of a counter without counting a hit (e.g. "too many failures?"). */
  async peek(rule: RateLimitRule, subject: string): Promise<RateLimitDecision> {
    const key = `rl:${rule.name}:${subject}`;
    if (this.redis.isReady()) {
      try {
        const [count, ttl] = await Promise.all([
          this.redis.client.get(key),
          this.redis.client.pttl(key),
        ]);
        return peekDecision(rule.limit, count === null ? 0 : Number(count), ttl);
      } catch (error: unknown) {
        this.logFallback(error);
      }
    }
    const entry = this.memory.get(key);
    const now = Date.now();
    if (entry === undefined || entry.resetAt <= now) return peekDecision(rule.limit, 0, 0);
    return peekDecision(rule.limit, entry.count, entry.resetAt - now);
  }

  private consumeInMemory(key: string, limit: number, windowMs: number): RateLimitDecision {
    const now = Date.now();
    let entry = this.memory.get(key);
    if (entry === undefined || entry.resetAt <= now) {
      this.evictIfFull(now);
      entry = { count: 0, resetAt: now + windowMs };
      this.memory.set(key, entry);
    }
    entry.count += 1;
    return decide(limit, entry.count, entry.resetAt - now);
  }

  private evictIfFull(now: number): void {
    if (this.memory.size < MAX_MEMORY_KEYS) return;
    for (const [key, entry] of this.memory) {
      if (entry.resetAt <= now) this.memory.delete(key);
    }
    // Still full: drop the oldest entries (Map preserves insertion order).
    for (const key of this.memory.keys()) {
      if (this.memory.size < MAX_MEMORY_KEYS) break;
      this.memory.delete(key);
    }
  }

  private logFallback(error: unknown): void {
    if (this.fallbackLogged) return;
    this.fallbackLogged = true;
    this.logger.warn(
      { err: error },
      'Redis unavailable for rate limiting; using per-instance in-memory limits',
    );
  }
}

function decide(limit: number, count: number, ttlMs: number): RateLimitDecision {
  const allowed = count <= limit;
  return {
    allowed,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(ttlMs / 1000)),
  };
}

/** Blocked once the limit is reached (the next hit would exceed it). */
function peekDecision(limit: number, count: number, ttlMs: number): RateLimitDecision {
  const allowed = count < limit;
  return {
    allowed,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(ttlMs / 1000)),
  };
}

function parseReply(reply: unknown): [number, number] {
  if (
    Array.isArray(reply) &&
    reply.length === 2 &&
    typeof reply[0] === 'number' &&
    typeof reply[1] === 'number'
  ) {
    return [reply[0], reply[1]];
  }
  throw new Error('Unexpected reply from rate limit script');
}
