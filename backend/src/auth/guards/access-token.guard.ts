import { HttpStatus, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import { AppException, ErrorCode } from '../../common/errors/app.exception';
import type { UserRole } from '../../generated/prisma/client';
import { IS_PUBLIC, REQUIRED_ROLES } from '../decorators/auth.decorators';
import { SessionService } from '../session.service';
import { AccessTokenError, TokenService } from '../token.service';

/**
 * Global HTTP guard: every route requires a valid access token unless marked `@Public()`.
 *
 * Validation = JWT signature/expiry/issuer/audience + the session is still active and the
 * account still ACTIVE. The second check makes logout, "sign out other devices", password
 * changes and suspensions effective immediately instead of after the token expires.
 * WebSocket connections are authenticated separately by the gateway.
 */
@Injectable()
export class AccessTokenGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, targets) === true) {
      return true;
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const token = bearerToken(request);
    if (token === undefined) {
      throw unauthorized(response, ErrorCode.AUTH_REQUIRED, 'Authentication required');
    }

    let claims;
    try {
      claims = await this.tokens.verifyAccessToken(token);
    } catch (error: unknown) {
      if (error instanceof AccessTokenError && error.reason === 'expired') {
        throw unauthorized(response, ErrorCode.ACCESS_TOKEN_EXPIRED, 'Access token has expired');
      }
      throw unauthorized(response, ErrorCode.INVALID_ACCESS_TOKEN, 'Access token is invalid');
    }

    const user = await this.sessions.authenticate(claims);
    if (user === null) {
      throw unauthorized(response, ErrorCode.SESSION_REVOKED, 'Session is no longer valid');
    }
    Object.assign(request, { user });

    const roles = this.reflector.getAllAndOverride<UserRole[] | undefined>(REQUIRED_ROLES, targets);
    if (roles !== undefined && !roles.includes(user.role)) {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.INSUFFICIENT_ROLE,
        'Insufficient permissions',
      );
    }
    return true;
  }
}

export function bearerToken(request: Request): string | undefined {
  const header = request.headers.authorization;
  if (header === undefined) return undefined;
  const [scheme, value] = header.split(' ');
  return scheme?.toLowerCase() === 'bearer' && value !== undefined && value !== ''
    ? value
    : undefined;
}

function unauthorized(response: Response, code: string, message: string): AppException {
  response.setHeader('WWW-Authenticate', 'Bearer');
  return new AppException(HttpStatus.UNAUTHORIZED, code, message);
}
