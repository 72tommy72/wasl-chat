import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { RedisService } from '../infrastructure/redis/redis.service';

/** Short on purpose: it bounds staleness if an invalidation is lost (crash during an outage). */
const TTL_MS = 2 * 60 * 1000;
/** Marks "cached: no members" (an empty Redis set cannot exist). */
const NONE = '-';

const membersKey = (conversationId: string): string => `conv:${conversationId}:members`;
const generationKey = (conversationId: string): string => `conv:${conversationId}:gen`;

/** Reads the generation and the cached set in one round trip. */
const READ_SCRIPT = `
return { redis.call('GET', KEYS[1]) or '0', redis.call('SMEMBERS', KEYS[2]) }
`;

/**
 * Fills the cache only if no invalidation happened since the generation was read. Without this
 * check, a slow reader could put a member list from before a removal back into the cache after
 * the removal invalidated it, and the removed member would keep receiving pushes.
 */
const FILL_SCRIPT = `
if (redis.call('GET', KEYS[1]) or '0') ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[2])
redis.call('SADD', KEYS[2], unpack(ARGV, 3))
redis.call('PEXPIRE', KEYS[2], ARGV[2])
return 1
`;

const INVALIDATE_SCRIPT = `
redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[1])
redis.call('DEL', KEYS[2])
return 1
`;

/**
 * Member lists of conversations, for realtime fan-out (every message, receipt and typing event
 * needs them). Authorization never reads this cache: membership checks always go to PostgreSQL.
 *
 * Invalidated right after each membership change commits, before its events are published.
 * Redis down → reads go to the database, and invalidations that could not be applied are kept
 * and replayed when the connection is back. Nothing fails.
 */
@Injectable()
export class MembershipCache {
  private readonly pending = new Set<string>();

  constructor(
    private readonly redis: RedisService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(MembershipCache.name);
    this.redis.client.on('ready', () => {
      void this.replayPending();
    });
  }

  async memberIds(conversationId: string, load: () => Promise<string[]>): Promise<string[]> {
    if (!this.redis.isReady()) return load();
    const keys = [generationKey(conversationId), membersKey(conversationId)];
    let generation: string;
    try {
      const [gen, members] = (await this.redis.client.eval(READ_SCRIPT, 2, ...keys)) as [
        string,
        string[],
      ];
      if (members.length > 0) return members.filter((id) => id !== NONE);
      generation = gen;
    } catch (error: unknown) {
      this.logger.warn({ err: error }, 'Membership cache read failed');
      return load();
    }

    const ids = await load();
    try {
      await this.redis.client.eval(
        FILL_SCRIPT,
        2,
        ...keys,
        generation,
        String(TTL_MS),
        ...(ids.length > 0 ? ids : [NONE]),
      );
    } catch (error: unknown) {
      this.logger.warn({ err: error }, 'Membership cache fill failed');
    }
    return ids;
  }

  async invalidate(conversationId: string): Promise<void> {
    if (!this.redis.isReady()) {
      this.pending.add(conversationId);
      return;
    }
    try {
      await this.redis.client.eval(
        INVALIDATE_SCRIPT,
        2,
        generationKey(conversationId),
        membersKey(conversationId),
        String(24 * 60 * 60 * 1000),
      );
    } catch (error: unknown) {
      // Until it is replayed (or the entry expires), fan-out may include a removed member's
      // devices: logged as an error because that is a privacy problem, not just a stale read.
      this.pending.add(conversationId);
      this.logger.error({ err: error, conversationId }, 'Membership cache invalidation failed');
    }
  }

  private async replayPending(): Promise<void> {
    const ids = [...this.pending];
    this.pending.clear();
    for (const id of ids) await this.invalidate(id);
  }
}
