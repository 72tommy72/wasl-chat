import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import type { EnvironmentVariables } from '../config/env.validation';
import type { Prisma, SessionRevokeReason, UserRole } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { RedisService } from '../infrastructure/redis/redis.service';
import { sessionOfMember, socketsKey } from '../realtime/presence.keys';
import type { AccessTokenClaims, AuthUser, ClientContext, TokenPair } from './auth.types';
import { SessionCache } from './session.cache';
import { TokenService } from './token.service';

/**
 * Two concurrent refreshes with the same token (two tabs waking up at once) are not an attack.
 * Inside this window the loser gets a 401 but the session survives.
 */
const ROTATION_RACE_GRACE_MS = 10_000;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SessionSummary {
  id: string;
  deviceName: string | null;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  /** A push token is registered for this device. */
  pushEnabled: boolean;
  /** The device has a live socket now; null when presence is unavailable (Redis down). */
  online: boolean | null;
}

/**
 * Sessions and refresh-token rotation.
 *
 * Every refresh consumes the presented token (single use) and issues a new one. Presenting an
 * already-consumed token outside the race window means it leaked (or was stolen and used first):
 * the whole session is revoked, which logs out both the attacker and the victim's device, and
 * the event is logged as a security incident.
 */
/** Devices that can be signed in at once, per user. */
export const MAX_ACTIVE_SESSIONS = 20;
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

@Injectable()
export class SessionService {
  private readonly refreshTtlMs: number;
  private readonly sessionMaxAgeMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly cache: SessionCache,
    private readonly events: DomainEvents,
    private readonly redis: RedisService,
    private readonly logger: PinoLogger,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.logger.setContext(SessionService.name);
    this.refreshTtlMs = config.get('REFRESH_TOKEN_TTL_DAYS', { infer: true }) * DAY_MS;
    this.sessionMaxAgeMs = config.get('SESSION_MAX_AGE_DAYS', { infer: true }) * DAY_MS;
  }

  async createSession(
    user: { id: string; role: UserRole },
    context: ClientContext,
  ): Promise<{ sessionId: string; tokens: TokenPair }> {
    const now = Date.now();
    const sessionExpiresAt = new Date(now + this.sessionMaxAgeMs);
    const refresh = this.tokens.generateOpaqueToken();
    const refreshExpiresAt = new Date(
      Math.min(now + this.refreshTtlMs, sessionExpiresAt.getTime()),
    );

    const session = await this.prisma.session.create({
      data: {
        userId: user.id,
        deviceName: context.deviceName ?? null,
        userAgent: truncate(context.userAgent, 512),
        ipAddress: truncate(context.ipAddress, 45),
        expiresAt: sessionExpiresAt,
        refreshTokens: { create: { tokenHash: refresh.hash, expiresAt: refreshExpiresAt } },
      },
      select: { id: true },
    });

    await this.enforceDeviceLimit(user.id);
    this.events.publish('session.created', { userId: user.id, sessionId: session.id });

    const accessToken = await this.tokens.signAccessToken({
      userId: user.id,
      sessionId: session.id,
      role: user.role,
    });
    return {
      sessionId: session.id,
      tokens: { accessToken, refreshToken: { token: refresh.token, expiresAt: refreshExpiresAt } },
    };
  }

  async rotate(
    rawRefreshToken: string,
    context: ClientContext,
  ): Promise<{ userId: string; tokens: TokenPair }> {
    const tokenHash = this.tokens.hashOpaqueToken(rawRefreshToken);
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: {
        session: { include: { user: { select: { id: true, role: true, status: true } } } },
      },
    });
    if (record === null) {
      throw invalidRefreshToken();
    }
    const { session } = record;
    const now = new Date();

    if (record.usedAt !== null) {
      await this.handleReuse(record.usedAt, session.id, session.userId);
    }
    if (
      record.expiresAt <= now ||
      session.revokedAt !== null ||
      session.expiresAt <= now ||
      session.user.status !== 'ACTIVE'
    ) {
      throw invalidRefreshToken();
    }

    const next = this.tokens.generateOpaqueToken();
    const nextExpiresAt = new Date(
      Math.min(now.getTime() + this.refreshTtlMs, session.expiresAt.getTime()),
    );
    const rotated = await this.prisma.$transaction(async (tx) => {
      // Conditional update: of two concurrent rotations, exactly one wins.
      const consumed = await tx.refreshToken.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: now },
      });
      if (consumed.count === 0) return false;
      await tx.refreshToken.create({
        data: { sessionId: session.id, tokenHash: next.hash, expiresAt: nextExpiresAt },
      });
      await tx.session.update({
        where: { id: session.id },
        data: {
          lastUsedAt: now,
          ...(context.userAgent === undefined
            ? {}
            : { userAgent: truncate(context.userAgent, 512) }),
          ...(context.ipAddress === undefined
            ? {}
            : { ipAddress: truncate(context.ipAddress, 45) }),
        },
      });
      return true;
    });
    if (!rotated) {
      // Lost the race to a concurrent rotation of the same token.
      throw new AppException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.REFRESH_TOKEN_REUSED,
        'Refresh token was already used',
      );
    }

    const accessToken = await this.tokens.signAccessToken({
      userId: session.user.id,
      sessionId: session.id,
      role: session.user.role,
    });
    return {
      userId: session.user.id,
      tokens: { accessToken, refreshToken: { token: next.token, expiresAt: nextExpiresAt } },
    };
  }

  /** Resolves the caller of an access token, or null if the session is no longer valid. */
  async authenticate(claims: AccessTokenClaims): Promise<AuthUser | null> {
    const session = await this.cache.getOrLoad(claims.sid, () => this.loadSession(claims.sid));
    if (session?.userId !== claims.sub) return null;
    if (session.revoked || session.expiresAt <= Date.now() || session.userStatus !== 'ACTIVE') {
      return null;
    }
    return { id: session.userId, sessionId: claims.sid, role: session.role };
  }

  async revoke(sessionId: string, reason: SessionRevokeReason): Promise<void> {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { userId: true },
    });
    const revoked = await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    await this.cache.invalidate([sessionId]);
    if (revoked.count > 0 && session !== null) {
      this.events.publish('session.revoked', {
        userId: session.userId,
        sessionIds: [sessionId],
        reason,
      });
    }
  }

  async revokeAllForUser(
    userId: string,
    reason: SessionRevokeReason,
    options: { exceptSessionId?: string; tx?: Prisma.TransactionClient } = {},
  ): Promise<string[]> {
    const db = options.tx ?? this.prisma;
    const active = await db.session.findMany({
      where: {
        userId,
        revokedAt: null,
        ...(options.exceptSessionId === undefined ? {} : { id: { not: options.exceptSessionId } }),
      },
      select: { id: true },
    });
    const ids = active.map(({ id }) => id);
    if (ids.length === 0) return [];
    await db.session.updateMany({
      where: { id: { in: ids }, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    if (options.tx === undefined) {
      await this.announceRevoked(userId, ids, reason);
    }
    return ids;
  }

  /**
   * Invalidates the session cache and publishes `session.revoked`. Callers that revoked inside
   * their own transaction must call this after the commit: invalidating earlier would let a
   * concurrent request re-cache the not-yet-revoked session for the cache TTL.
   */
  async announceRevoked(
    userId: string,
    sessionIds: string[],
    reason: SessionRevokeReason,
  ): Promise<void> {
    if (sessionIds.length === 0) return;
    await this.cache.invalidate(sessionIds);
    this.events.publish('session.revoked', { userId, sessionIds, reason });
  }

  /**
   * Marks a device as recently active (a socket connected). Written at most every 5 minutes per
   * session, so reconnect storms cost nothing.
   */
  async touch(sessionId: string): Promise<void> {
    const now = Date.now();
    await this.prisma.session.updateMany({
      where: {
        id: sessionId,
        revokedAt: null,
        lastUsedAt: { lt: new Date(now - TOUCH_INTERVAL_MS) },
      },
      data: { lastUsedAt: new Date(now) },
    });
  }

  /**
   * At most MAX_ACTIVE_SESSIONS devices per user: a new sign-in beyond that signs out the least
   * recently used ones (reason SESSION_LIMIT). Bounds per-user state and the reach of forgotten
   * or stolen devices. Two simultaneous sign-ins can briefly exceed it by one.
   */
  private async enforceDeviceLimit(userId: string): Promise<void> {
    const surplus = await this.prisma.session.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: [{ lastUsedAt: 'desc' }, { createdAt: 'desc' }],
      skip: MAX_ACTIVE_SESSIONS,
      select: { id: true },
    });
    if (surplus.length === 0) return;
    const ids = surplus.map(({ id }) => id);
    await this.prisma.session.updateMany({
      where: { id: { in: ids }, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'SESSION_LIMIT' },
    });
    await this.announceRevoked(userId, ids, 'SESSION_LIMIT');
  }

  async listActive(userId: string): Promise<SessionSummary[]> {
    const [sessions, online] = await Promise.all([
      this.prisma.session.findMany({
        where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { lastUsedAt: 'desc' },
        select: {
          id: true,
          deviceName: true,
          userAgent: true,
          ipAddress: true,
          createdAt: true,
          lastUsedAt: true,
          expiresAt: true,
          pushDevice: { select: { id: true } },
        },
      }),
      this.onlineSessionIds(userId),
    ]);
    return sessions.map(({ pushDevice, ...session }) => ({
      ...session,
      pushEnabled: pushDevice !== null,
      online: online === undefined ? null : online.has(session.id),
    }));
  }

  /** Sessions with a live socket on any instance (presence entries in Redis). */
  private async onlineSessionIds(userId: string): Promise<Set<string> | undefined> {
    if (!this.redis.isReady()) return undefined;
    try {
      const members = await this.redis.client.zrangebyscore(socketsKey(userId), Date.now(), '+inf');
      return new Set(members.map(sessionOfMember));
    } catch {
      return undefined;
    }
  }

  private async handleReuse(usedAt: Date, sessionId: string, userId: string): Promise<never> {
    if (Date.now() - usedAt.getTime() > ROTATION_RACE_GRACE_MS) {
      this.logger.warn(
        { event: 'refresh_token_reuse', userId, sessionId },
        'Consumed refresh token presented again; revoking the session',
      );
      await this.revoke(sessionId, 'REFRESH_TOKEN_REUSE');
    }
    throw new AppException(
      HttpStatus.UNAUTHORIZED,
      ErrorCode.REFRESH_TOKEN_REUSED,
      'Refresh token was already used',
    );
  }

  private async loadSession(sessionId: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: {
        userId: true,
        revokedAt: true,
        expiresAt: true,
        user: { select: { status: true, role: true } },
      },
    });
    if (session === null) return null;
    return {
      userId: session.userId,
      revoked: session.revokedAt !== null,
      expiresAt: session.expiresAt.getTime(),
      userStatus: session.user.status,
      role: session.user.role,
    };
  }
}

function invalidRefreshToken(): AppException {
  return new AppException(
    HttpStatus.UNAUTHORIZED,
    ErrorCode.INVALID_REFRESH_TOKEN,
    'Refresh token is invalid or expired',
  );
}

function truncate(value: string | undefined, max: number): string | null {
  if (value === undefined || value === '') return null;
  return value.length > max ? value.slice(0, max) : value;
}
