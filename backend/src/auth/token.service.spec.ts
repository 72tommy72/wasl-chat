import { createHmac } from 'node:crypto';

import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

import type { EnvironmentVariables } from '../config/env.validation';
import { AccessTokenError, JWT_AUDIENCE, JWT_ISSUER, TokenService } from './token.service';

const SECRET = 'unit-test-secret-that-is-long-enough-000';

function createService(ttlSeconds = 900): TokenService {
  const config = {
    get: (key: string) => (key === 'JWT_ACCESS_TTL_SECONDS' ? ttlSeconds : undefined),
  } as unknown as ConfigService<EnvironmentVariables, true>;
  return new TokenService(new JwtService({ secret: SECRET }), config);
}

function b64url(value: object | string): string {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString(
    'base64url',
  );
}

function forge(header: object, payload: object, secret = SECRET): string {
  const unsigned = `${b64url(header)}.${b64url(payload)}`;
  const signature = createHmac('sha256', secret).update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}

const validClaims = (overrides: object = {}) => ({
  sub: 'user-1',
  sid: 'session-1',
  role: 'USER',
  typ: 'access',
  iss: JWT_ISSUER,
  aud: JWT_AUDIENCE,
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 60,
  ...overrides,
});

describe('TokenService', () => {
  const tokens = createService();

  describe('access tokens', () => {
    it('round-trips claims and reports the expiry', async () => {
      const before = Date.now();
      const { token, expiresAt } = await tokens.signAccessToken({
        userId: 'user-1',
        sessionId: 'session-1',
        role: 'ADMIN',
      });

      await expect(tokens.verifyAccessToken(token)).resolves.toMatchObject({
        sub: 'user-1',
        sid: 'session-1',
        role: 'ADMIN',
        typ: 'access',
      });
      expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 900_000 - 1_000);
    });

    it('reports expired tokens distinctly (clients should refresh)', async () => {
      const expired = forge(
        { alg: 'HS256', typ: 'JWT' },
        validClaims({ exp: Math.floor(Date.now() / 1000) - 10 }),
      );
      await expect(tokens.verifyAccessToken(expired)).rejects.toEqual(
        new AccessTokenError('expired'),
      );
    });

    it.each([
      [
        'signed with another secret',
        forge({ alg: 'HS256' }, validClaims(), 'another-secret-another-secret-00'),
      ],
      ['alg none', `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(validClaims())}.`],
      ['HS512 instead of the pinned HS256', 'placeholder'],
      ['wrong audience', forge({ alg: 'HS256' }, validClaims({ aud: 'other-api' }))],
      ['wrong issuer', forge({ alg: 'HS256' }, validClaims({ iss: 'someone-else' }))],
      ['not an access token', forge({ alg: 'HS256' }, validClaims({ typ: 'refresh' }))],
      ['missing session id', forge({ alg: 'HS256' }, validClaims({ sid: undefined }))],
      ['unknown role', forge({ alg: 'HS256' }, validClaims({ role: 'SUPERUSER' }))],
      ['garbage', 'not.a.jwt'],
    ])('rejects a token %s', async (label, token) => {
      let candidate = token;
      if (label.startsWith('HS512')) {
        const unsigned = `${b64url({ alg: 'HS512' })}.${b64url(validClaims())}`;
        candidate = `${unsigned}.${createHmac('sha512', SECRET).update(unsigned).digest('base64url')}`;
      }
      await expect(tokens.verifyAccessToken(candidate)).rejects.toEqual(
        new AccessTokenError('invalid'),
      );
    });

    it('rejects a tampered payload', async () => {
      const { token } = await tokens.signAccessToken({ userId: 'u', sessionId: 's', role: 'USER' });
      const [header, , signature] = token.split('.');
      const tampered = `${String(header)}.${b64url(validClaims({ role: 'ADMIN' }))}.${String(signature)}`;

      await expect(tokens.verifyAccessToken(tampered)).rejects.toEqual(
        new AccessTokenError('invalid'),
      );
    });
  });

  describe('opaque tokens', () => {
    it('generates 256-bit url-safe tokens and stores only a SHA-256', () => {
      const { token, hash } = tokens.generateOpaqueToken();

      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hash).toBe(tokens.hashOpaqueToken(token));
      expect(tokens.generateOpaqueToken().token).not.toBe(token);
    });
  });
});
