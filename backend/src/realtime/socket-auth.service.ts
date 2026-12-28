import { HttpStatus, Injectable } from '@nestjs/common';
import type { Socket } from 'socket.io';

import type { AuthUser, VerifiedAccessToken } from '../auth/auth.types';
import { SessionService } from '../auth/session.service';
import { AccessTokenError, TokenService } from '../auth/token.service';
import { AppException, ErrorCode } from '../common/errors/app.exception';

type Handshake = Socket['handshake'];

export interface SocketIdentity {
  user: AuthUser;
  token: VerifiedAccessToken;
}

/**
 * Authenticates WebSocket connections with the same rules as HTTP: a valid access token whose
 * session is still active. The token comes from the Socket.IO `auth` payload
 * (`io(url, { auth: { token } })`) or an `Authorization: Bearer` header for non-browser clients.
 * Tokens in the query string are refused on purpose: URLs end up in proxy and access logs.
 */
@Injectable()
export class SocketAuthService {
  constructor(
    private readonly tokens: TokenService,
    private readonly sessions: SessionService,
  ) {}

  async authenticate(handshake: Pick<Handshake, 'auth' | 'headers'>): Promise<SocketIdentity> {
    const raw = tokenFrom(handshake);
    if (raw === undefined) {
      throw unauthorized(ErrorCode.AUTH_REQUIRED, 'Authentication required');
    }
    let token: VerifiedAccessToken;
    try {
      token = await this.tokens.verifyAccessToken(raw);
    } catch (error: unknown) {
      if (error instanceof AccessTokenError && error.reason === 'expired') {
        throw unauthorized(ErrorCode.ACCESS_TOKEN_EXPIRED, 'Access token has expired');
      }
      throw unauthorized(ErrorCode.INVALID_ACCESS_TOKEN, 'Access token is invalid');
    }
    return { user: await this.check(token), token };
  }

  /** Re-checked before every client event: a session can end while the socket is open. */
  async check(token: VerifiedAccessToken): Promise<AuthUser> {
    if (token.exp * 1000 <= Date.now()) {
      throw unauthorized(ErrorCode.ACCESS_TOKEN_EXPIRED, 'Access token has expired');
    }
    const user = await this.sessions.authenticate(token);
    if (user === null) {
      throw unauthorized(ErrorCode.SESSION_REVOKED, 'Session is no longer valid');
    }
    return user;
  }
}

function tokenFrom(handshake: Pick<Handshake, 'auth' | 'headers'>): string | undefined {
  const auth: unknown = handshake.auth;
  if (typeof auth === 'object' && auth !== null && 'token' in auth) {
    const token = auth.token;
    if (typeof token === 'string' && token !== '') {
      return token.startsWith('Bearer ') ? token.slice('Bearer '.length) : token;
    }
  }
  const header = handshake.headers.authorization;
  if (typeof header === 'string') {
    const [scheme, value] = header.split(' ');
    if (scheme?.toLowerCase() === 'bearer' && value !== undefined && value !== '') return value;
  }
  return undefined;
}

function unauthorized(code: string, message: string): AppException {
  return new AppException(HttpStatus.UNAUTHORIZED, code, message);
}
