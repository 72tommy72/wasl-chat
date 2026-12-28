import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import type { Request } from 'express';

import { AppException } from '../../common/errors/app.exception';
import type { AccessTokenClaims, AuthUser } from '../auth.types';
import { IS_PUBLIC, REQUIRED_ROLES } from '../decorators/auth.decorators';
import type { SessionService } from '../session.service';
import { AccessTokenError, type TokenService } from '../token.service';

import { AccessTokenGuard, bearerToken } from './access-token.guard';

const claims: AccessTokenClaims = { sub: 'u1', sid: 's1', role: 'USER', typ: 'access' };
const user: AuthUser = { id: 'u1', sessionId: 's1', role: 'USER' };

function setup(options: {
  authorization?: string;
  isPublic?: boolean;
  roles?: string[];
  verify?: () => Promise<AccessTokenClaims>;
  session?: AuthUser | null;
}) {
  const reflector = new Reflector();
  jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key: unknown) => {
    if (key === IS_PUBLIC) return options.isPublic;
    if (key === REQUIRED_ROLES) return options.roles;
    return undefined;
  });
  const tokens = { verifyAccessToken: jest.fn(options.verify ?? (() => Promise.resolve(claims))) };
  const sessions = {
    authenticate: jest.fn(() =>
      Promise.resolve(options.session === undefined ? user : options.session),
    ),
  };
  const guard = new AccessTokenGuard(
    reflector,
    tokens as unknown as TokenService,
    sessions as unknown as SessionService,
  );
  const setHeader = jest.fn();
  const request = {
    headers: options.authorization === undefined ? {} : { authorization: options.authorization },
  } as unknown as Request & { user?: AuthUser };
  const context = new ExecutionContextHost([request, { setHeader }]);
  context.setType('http');
  return { guard, tokens, sessions, setHeader, request, context };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof AppException)) throw new Error('expected an AppException');
  return `${String(error.getStatus())} ${error.code}`;
}

describe('AccessTokenGuard', () => {
  it('lets public routes through without a token', async () => {
    const { guard, context, tokens } = setup({ isPublic: true });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(tokens.verifyAccessToken).not.toHaveBeenCalled();
  });

  it('requires a bearer token and advertises the scheme', async () => {
    const { guard, context, setHeader } = setup({});
    await expect(codeOf(guard.canActivate(context))).resolves.toBe('401 AUTH_REQUIRED');
    expect(setHeader).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer');
  });

  it('distinguishes expired from invalid tokens', async () => {
    const expired = setup({
      authorization: 'Bearer t',
      verify: () => Promise.reject(new AccessTokenError('expired')),
    });
    await expect(codeOf(expired.guard.canActivate(expired.context))).resolves.toBe(
      '401 ACCESS_TOKEN_EXPIRED',
    );

    const invalid = setup({
      authorization: 'Bearer t',
      verify: () => Promise.reject(new AccessTokenError('invalid')),
    });
    await expect(codeOf(invalid.guard.canActivate(invalid.context))).resolves.toBe(
      '401 INVALID_ACCESS_TOKEN',
    );
  });

  it('rejects valid tokens of revoked sessions', async () => {
    const { guard, context } = setup({ authorization: 'Bearer t', session: null });
    await expect(codeOf(guard.canActivate(context))).resolves.toBe('401 SESSION_REVOKED');
  });

  it('attaches the caller to the request', async () => {
    const { guard, context, request } = setup({ authorization: 'bearer t' });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual(user);
  });

  it('enforces @Roles()', async () => {
    const forbidden = setup({ authorization: 'Bearer t', roles: ['ADMIN'] });
    await expect(codeOf(forbidden.guard.canActivate(forbidden.context))).resolves.toBe(
      '403 INSUFFICIENT_ROLE',
    );

    const allowed = setup({
      authorization: 'Bearer t',
      roles: ['ADMIN'],
      session: { ...user, role: 'ADMIN' },
    });
    await expect(allowed.guard.canActivate(allowed.context)).resolves.toBe(true);
  });

  it('ignores non-HTTP contexts (the WebSocket gateway authenticates itself)', async () => {
    const { guard, context } = setup({});
    context.setType('ws');
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });
});

describe('bearerToken', () => {
  it.each([
    ['Bearer abc', 'abc'],
    ['bearer abc', 'abc'],
    ['Basic abc', undefined],
    ['Bearer', undefined],
    ['Bearer ', undefined],
  ])('%j → %j', (header, expected) => {
    expect(bearerToken({ headers: { authorization: header } } as Request)).toBe(expected);
  });
});
