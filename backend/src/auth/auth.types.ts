import type { Request } from 'express';

import type { UserRole } from '../generated/prisma/client';

/** The caller of an authenticated request (HTTP or WebSocket). */
export interface AuthUser {
  id: string;
  sessionId: string;
  role: UserRole;
}

export interface AuthenticatedRequest extends Request {
  user: AuthUser;
}

/** Claims of an access token (JWT, HS256). */
export interface AccessTokenClaims {
  sub: string;
  sid: string;
  role: UserRole;
  typ: 'access';
}

/** Claims of a verified access token, including the registered expiry (seconds since epoch). */
export interface VerifiedAccessToken extends AccessTokenClaims {
  exp: number;
}

export interface IssuedToken {
  token: string;
  expiresAt: Date;
}

export interface TokenPair {
  accessToken: IssuedToken;
  refreshToken: IssuedToken;
}

/** Where a login/refresh came from, recorded on the session. */
export interface ClientContext {
  deviceName?: string | undefined;
  userAgent?: string | undefined;
  ipAddress?: string | undefined;
}
