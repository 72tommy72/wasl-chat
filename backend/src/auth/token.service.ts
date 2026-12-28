import { createHash, randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

import type { EnvironmentVariables } from '../config/env.validation';
import { UserRole } from '../generated/prisma/client';
import type { AccessTokenClaims, IssuedToken, VerifiedAccessToken } from './auth.types';

export const JWT_ISSUER = 'chat-backend';
export const JWT_AUDIENCE = 'chat-api';

export class AccessTokenError extends Error {
  constructor(readonly reason: 'expired' | 'invalid') {
    super(`Access token ${reason}`);
    this.name = 'AccessTokenError';
  }
}

/**
 * Access tokens: short-lived JWTs (HS256) carrying the user id, session id and role. The
 * algorithm is pinned on verification, so `alg: none` or algorithm-confusion tokens fail.
 *
 * Opaque tokens (refresh, email verification, password reset): 256 random bits, base64url.
 * Only their SHA-256 is stored; a slow hash is unnecessary because they are not guessable.
 */
@Injectable()
export class TokenService {
  private readonly accessTtlSeconds: number;

  constructor(
    private readonly jwt: JwtService,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.accessTtlSeconds = config.get('JWT_ACCESS_TTL_SECONDS', { infer: true });
  }

  async signAccessToken(claims: {
    userId: string;
    sessionId: string;
    role: UserRole;
  }): Promise<IssuedToken> {
    const payload: AccessTokenClaims = {
      sub: claims.userId,
      sid: claims.sessionId,
      role: claims.role,
      typ: 'access',
    };
    const token = await this.jwt.signAsync(payload, {
      algorithm: 'HS256',
      expiresIn: this.accessTtlSeconds,
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    return { token, expiresAt: new Date(Date.now() + this.accessTtlSeconds * 1000) };
  }

  async verifyAccessToken(token: string): Promise<VerifiedAccessToken> {
    let payload: unknown;
    try {
      payload = await this.jwt.verifyAsync<object>(token, {
        algorithms: ['HS256'],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });
    } catch (error: unknown) {
      const expired = error instanceof Error && error.name === 'TokenExpiredError';
      throw new AccessTokenError(expired ? 'expired' : 'invalid');
    }
    if (!isAccessTokenClaims(payload)) {
      throw new AccessTokenError('invalid');
    }
    return payload;
  }

  generateOpaqueToken(): { token: string; hash: string } {
    const token = randomBytes(32).toString('base64url');
    return { token, hash: this.hashOpaqueToken(token) };
  }

  hashOpaqueToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}

function isAccessTokenClaims(value: unknown): value is VerifiedAccessToken {
  if (typeof value !== 'object' || value === null) return false;
  const claims = value as Record<string, unknown>;
  return (
    claims.typ === 'access' &&
    typeof claims.exp === 'number' &&
    typeof claims.sub === 'string' &&
    typeof claims.sid === 'string' &&
    typeof claims.role === 'string' &&
    Object.values(UserRole).includes(claims.role as UserRole)
  );
}
