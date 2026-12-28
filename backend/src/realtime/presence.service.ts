import {
  Inject,
  Injectable,
  Optional,
  type BeforeApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { RedisService } from '../infrastructure/redis/redis.service';
import { RealtimeEmitter } from './realtime.emitter';
import { socketsKey } from './presence.keys';
import { presenceRoom, ServerEvent } from './realtime.types';

export interface PresenceOptions {
  /** A socket counts as online until this long after its last heartbeat. */
  ttlMs: number;
  /** How often this instance refreshes its sockets' entries. Well below `ttlMs`. */
  heartbeatMs: number;
  /** How often expired entries (sockets of a crashed instance) are cleaned up. */
  sweepMs: number;
}

export const PRESENCE_OPTIONS = Symbol('PRESENCE_OPTIONS');

const DEFAULT_OPTIONS: PresenceOptions = { ttlMs: 60_000, heartbeatMs: 25_000, sweepMs: 30_000 };

export interface PresenceStatus {
  userId: string;
  online: boolean;
  lastSeenAt: Date | null;
}

/** userId → latest socket expiry, so the sweeper finds users whose sockets all expired. */
const ONLINE_KEY = 'presence:online';
const SWEEP_LOCK_KEY = 'presence:sweep-lock';

/** Returns the number of live sockets after adding this one (1 = the user just came online). */
const CONNECT_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
redis.call('ZADD', KEYS[2], 'GT', ARGV[2], ARGV[5])
return redis.call('ZCARD', KEYS[1])
`;

/** Returns 1 if removing this socket took the user offline. */
const DISCONNECT_SCRIPT = `
local removed = redis.call('ZREM', KEYS[1], ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZCARD', KEYS[1]) > 0 then return 0 end
redis.call('ZREM', KEYS[2], ARGV[3])
return removed
`;

/** For the sweeper: 1 if the user has no live socket left (and is now marked offline). */
const SWEEP_USER_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZCARD', KEYS[1]) > 0 then return 0 end
return redis.call('ZREM', KEYS[2], ARGV[2])
`;

/**
 * Who is online, in Redis, across all instances.
 *
 * Each socket is an entry in its user's sorted set, scored by its expiry. The instance holding the
 * socket refreshes the score every heartbeat; a user is online while any entry is unexpired. A
 * crashed instance stops refreshing, so its sockets expire on their own and the sweeper reports
 * those users offline. Transitions (first socket in, last socket out) are decided atomically in
 * Lua scripts, so two devices connecting or leaving at once cannot produce a wrong online/offline
 * event. Going offline records `users.last_seen_at`.
 *
 * Redis is a soft dependency. While it is unavailable, presence falls back to the sockets of this
 * instance, which is the whole truth with one API instance: users connected here still show as
 * online, users connected elsewhere appear offline. Nothing else fails.
 */
@Injectable()
export class PresenceService implements OnModuleInit, BeforeApplicationShutdown {
  private readonly options: PresenceOptions;
  /** This instance's sockets: socketId → userId. */
  private readonly local = new Map<string, string>();
  private heartbeat: NodeJS.Timeout | undefined;
  private closing = false;
  private sweeper: NodeJS.Timeout | undefined;

  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
    private readonly emitter: RealtimeEmitter,
    private readonly logger: PinoLogger,
    @Optional() @Inject(PRESENCE_OPTIONS) options?: Partial<PresenceOptions>,
  ) {
    this.logger.setContext(PresenceService.name);
    this.options = { ...DEFAULT_OPTIONS, ...options };
    // A restart empties Redis (a memory-only instance loses everything) while the sockets stay
    // connected: rebuild this instance's entries at once instead of waiting for the heartbeat.
    this.redis.client.on('ready', () => void this.restore());
  }

  onModuleInit(): void {
    this.heartbeat = setInterval(() => void this.refresh(), this.options.heartbeatMs);
    this.heartbeat.unref();
    this.sweeper = setInterval(() => void this.sweep(), this.options.sweepMs);
    this.sweeper.unref();
  }

  /**
   * Before the gateway closes every socket. From here on, disconnects are not recorded one by one
   * (thousands of Redis and database writes would slow the shutdown down, and the users usually
   * reconnect to another instance within seconds): their entries simply stop being refreshed, and
   * the sweeper of a remaining instance reports them offline once they expire.
   */
  beforeApplicationShutdown(): void {
    this.closing = true;
    clearInterval(this.heartbeat);
    clearInterval(this.sweeper);
  }

  async connected(userId: string, socketId: string): Promise<void> {
    this.local.set(socketId, userId);
    const now = Date.now();
    const live = await this.attempt('connect', () =>
      this.redis.client.eval(
        CONNECT_SCRIPT,
        2,
        socketsKey(userId),
        ONLINE_KEY,
        String(now),
        String(now + this.options.ttlMs),
        socketId,
        String(this.options.ttlMs * 2),
        userId,
      ),
    );
    if (live === 1) this.announce({ userId, online: true, lastSeenAt: null });
    // Without Redis this instance's sockets are the only presence there is (see localCount).
    else if (live === undefined && !this.redis.isReady() && this.localCount(userId) === 1) {
      this.announce({ userId, online: true, lastSeenAt: null });
    }
  }

  async disconnected(userId: string, socketId: string): Promise<void> {
    this.local.delete(socketId);
    if (this.closing) return;
    const wentOffline = await this.attempt('disconnect', () =>
      this.redis.client.eval(
        DISCONNECT_SCRIPT,
        2,
        socketsKey(userId),
        ONLINE_KEY,
        String(Date.now()),
        socketId,
        userId,
      ),
    );
    if (wentOffline === 1) await this.markOffline(userId);
    else if (wentOffline === undefined && !this.redis.isReady() && this.localCount(userId) === 0) {
      await this.markOffline(userId);
    }
  }

  /**
   * Live sockets of a user across all instances; without Redis, the sockets of this instance
   * (undefined only when Redis is reachable but the query failed).
   */
  async socketCount(userId: string): Promise<number | undefined> {
    const count = await this.attempt('count', () =>
      this.redis.client.zcount(socketsKey(userId), Date.now(), '+inf'),
    );
    if (count !== undefined) return count;
    return this.redis.isReady() ? undefined : this.localCount(userId);
  }

  /**
   * Which of the given users have a live socket on any instance (one Redis round trip, no
   * database). Without Redis: the users with a socket on this instance. Undefined only when
   * Redis is reachable but the query failed, so notifications treat everyone as offline then.
   */
  async onlineAmong(userIds: readonly string[]): Promise<Set<string> | undefined> {
    if (userIds.length === 0) return new Set();
    const now = Date.now();
    const counts = await this.attempt('online', async () => {
      const pipeline = this.redis.client.pipeline();
      for (const userId of userIds) pipeline.zcount(socketsKey(userId), now, '+inf');
      const replies = (await pipeline.exec()) ?? [];
      return replies.map(([error, count]) => (error === null ? Number(count) : 0));
    });
    if (counts === undefined) {
      if (this.redis.isReady()) return undefined;
      return new Set(userIds.filter((userId) => this.localCount(userId) > 0));
    }
    return new Set(userIds.filter((_, index) => (counts[index] ?? 0) > 0));
  }

  /** Current status of the given users (the caller has checked the viewer may see them). */
  async statuses(userIds: readonly string[]): Promise<PresenceStatus[]> {
    if (userIds.length === 0) return [];
    const now = Date.now();
    const counts = await this.attempt('status', async () => {
      const pipeline = this.redis.client.pipeline();
      for (const userId of userIds) pipeline.zcount(socketsKey(userId), now, '+inf');
      const replies = (await pipeline.exec()) ?? [];
      return replies.map(([error, count]) => (error === null ? Number(count) : 0));
    });
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...userIds] } },
      select: { id: true, lastSeenAt: true },
    });
    const lastSeen = new Map(users.map((user) => [user.id, user.lastSeenAt]));
    const fromThisInstance = counts === undefined && !this.redis.isReady();
    return userIds.map((userId, index) => {
      const online = fromThisInstance
        ? this.localCount(userId) > 0
        : (Array.isArray(counts) ? (counts[index] ?? 0) : 0) > 0;
      return { userId, online, lastSeenAt: online ? null : (lastSeen.get(userId) ?? null) };
    });
  }

  /** Refreshes the expiry of every socket on this instance. */
  async refresh(): Promise<void> {
    if (this.local.size === 0 || !this.redis.isReady()) return;
    const expiry = String(Date.now() + this.options.ttlMs);
    const pipeline = this.redis.client.pipeline();
    for (const [socketId, userId] of this.local) {
      pipeline.zadd(socketsKey(userId), expiry, socketId);
      pipeline.pexpire(socketsKey(userId), this.options.ttlMs * 2);
      pipeline.zadd(ONLINE_KEY, 'GT', expiry, userId);
    }
    await this.attempt('heartbeat', () => pipeline.exec());
  }

  /**
   * Reports users offline whose sockets all expired without a disconnect (crashed instance,
   * network partition). One instance sweeps at a time (lock); a duplicate sweep would only repeat
   * an idempotent "offline".
   */
  async sweep(): Promise<void> {
    if (!this.redis.isReady()) return;
    const now = Date.now();
    await this.attempt('sweep', async () => {
      const locked = await this.redis.client.set(
        SWEEP_LOCK_KEY,
        '1',
        'PX',
        Math.max(1, this.options.sweepMs - 100),
        'NX',
      );
      if (locked !== 'OK') return;
      const stale = await this.redis.client.zrangebyscore(ONLINE_KEY, '-inf', now, 'LIMIT', 0, 500);
      for (const userId of stale) {
        const offline = await this.redis.client.eval(
          SWEEP_USER_SCRIPT,
          2,
          socketsKey(userId),
          ONLINE_KEY,
          String(now),
          userId,
        );
        if (offline === 1) await this.markOffline(userId);
      }
    });
  }

  /**
   * Re-asserts this instance's sockets after Redis comes back. A restart empties the keys (a
   * memory-only instance keeps nothing), so they are rebuilt at once rather than at the next
   * heartbeat, and the users connected here are announced online again for clients that saw them
   * go offline during the outage.
   */
  private async restore(): Promise<void> {
    await this.refresh();
    if (this.local.size === 0 || !this.redis.isReady()) return;
    for (const userId of new Set(this.local.values())) {
      this.announce({ userId, online: true, lastSeenAt: null });
    }
  }

  /**
   * Sockets of this user on this instance. With one API instance this is the truth while Redis is
   * unavailable; with several, presence is only as good as Redis is, and a user connected to
   * another instance shows as offline.
   */
  private localCount(userId: string): number {
    let count = 0;
    for (const owner of this.local.values()) if (owner === userId) count += 1;
    return count;
  }

  private async markOffline(userId: string): Promise<void> {
    const lastSeenAt = new Date();
    await this.prisma.user.updateMany({ where: { id: userId }, data: { lastSeenAt } });
    this.announce({ userId, online: false, lastSeenAt });
  }

  private announce(status: PresenceStatus): void {
    this.emitter.toRoom(presenceRoom(status.userId), ServerEvent.PRESENCE_UPDATED, status);
  }

  private async attempt<T>(operation: string, run: () => Promise<T>): Promise<T | undefined> {
    if (!this.redis.isReady()) return undefined;
    try {
      return await run();
    } catch (error: unknown) {
      this.logger.warn({ err: error, operation }, 'Presence update failed');
      return undefined;
    }
  }
}
