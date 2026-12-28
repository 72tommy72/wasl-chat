import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { PasswordService } from '../../src/auth/password.service';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { MAIL_TRANSPORT } from '../../src/mail/mail.types';
import type {
  CapturedMail,
  MemoryMailTransport,
} from '../../src/mail/transports/memory-mail.transport';

export const DEFAULT_PASSWORD = 'correct-horse-battery-staple';

export interface TestUser {
  id: string;
  email: string;
  username: string;
  displayName: string;
  password: string;
  accessToken: string;
  refreshToken: string;
}

export interface AuthBody {
  user: {
    id: string;
    email: string;
    username: string;
    displayName: string;
    emailVerified: boolean;
  };
  tokens: {
    accessToken: string;
    refreshToken: string;
    accessTokenExpiresAt: string;
    refreshTokenExpiresAt: string;
  };
}

export function outbox(app: INestApplication): MemoryMailTransport {
  return app.get<MemoryMailTransport>(MAIL_TRANSPORT);
}

export function tokenFrom(mail: CapturedMail): string {
  const match = /token=([A-Za-z0-9_-]+)/.exec(mail.text);
  if (match?.[1] === undefined) throw new Error(`No token in email "${mail.subject}"`);
  return match[1];
}

let counter = 0;
export function uniqueUserData(prefix = 'u'): {
  email: string;
  username: string;
  displayName: string;
} {
  const suffix = `${Date.now().toString(36)}${(counter++).toString(36)}`;
  return {
    email: `${prefix}_${suffix}@example.com`,
    username: `${prefix}_${suffix}`.slice(0, 30),
    displayName: `${prefix.toUpperCase()} ${suffix}`,
  };
}

export async function login(
  app: NestExpressApplication,
  email: string,
  password: string,
  deviceName?: string,
): Promise<AuthBody> {
  const res = await request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .send({ email, password, ...(deviceName === undefined ? {} : { deviceName }) })
    .expect(200);
  return res.body as AuthBody;
}

const hashes = new Map<string, Promise<string>>();

/**
 * Fast path for suites that just need signed-in users: inserts a verified account directly and
 * signs in through the real login endpoint. (The full sign-up flow is covered by auth.e2e-spec.)
 */
export async function createUser(
  app: NestExpressApplication,
  overrides: Partial<{
    email: string;
    username: string;
    displayName: string;
    password: string;
    role: 'USER' | 'ADMIN';
  }> = {},
): Promise<TestUser> {
  const data = { ...uniqueUserData(), ...overrides };
  const password = overrides.password ?? DEFAULT_PASSWORD;
  let hash = hashes.get(password);
  if (hash === undefined) {
    hash = app.get(PasswordService).hash(password);
    hashes.set(password, hash);
  }
  const user = await app.get(PrismaService).user.create({
    data: {
      email: data.email,
      username: data.username,
      displayName: data.displayName,
      passwordHash: await hash,
      emailVerifiedAt: new Date(),
      role: overrides.role ?? 'USER',
    },
  });
  const body = await login(app, user.email, password);
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    displayName: user.displayName,
    password,
    accessToken: body.tokens.accessToken,
    refreshToken: body.tokens.refreshToken,
  };
}

export const bearer = (user: { accessToken: string }): { Authorization: string } => ({
  Authorization: `Bearer ${user.accessToken}`,
});
