import { argon2Sync, randomBytes } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import {
  bearer,
  createUser,
  DEFAULT_PASSWORD,
  login,
  outbox,
  tokenFrom,
  uniqueUserData,
  type AuthBody,
} from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { createTestApp } from '../utils/test-app';

interface ErrorBody {
  error: {
    statusCode: number;
    code: string;
    message: string;
    details?: { field: string; rule: string }[];
  };
}

const codeOf = (res: request.Response): string => (res.body as ErrorBody).error.code;

describe('Authentication (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    outbox(app).clear();
  });

  describe('registration and email verification', () => {
    it('registers, requires verification before login, then signs in', async () => {
      const data = uniqueUserData('reg');

      const registered = await http()
        .post('/api/v1/auth/register')
        .send({ ...data, email: `  ${data.email.toUpperCase()} `, password: DEFAULT_PASSWORD })
        .expect(202);
      expect(registered.body).toEqual({ message: expect.any(String) as unknown });

      const blocked = await http()
        .post('/api/v1/auth/login')
        .send({ email: data.email, password: DEFAULT_PASSWORD });
      expect(blocked.status).toBe(403);
      expect(codeOf(blocked)).toBe('EMAIL_NOT_VERIFIED');

      const mail = await outbox(app).waitFor(
        (m) => m.to === data.email && m.template === 'email-verification',
      );
      expect(mail.text).toContain('http://app.test/verify-email?token=');
      const token = tokenFrom(mail);

      await http().post('/api/v1/auth/verify-email').send({ token }).expect(204);
      const reused = await http().post('/api/v1/auth/verify-email').send({ token }).expect(400);
      expect(codeOf(reused)).toBe('INVALID_TOKEN');

      const body = await login(app, data.email, DEFAULT_PASSWORD, 'Test device');
      expect(body.user).toMatchObject({
        email: data.email,
        username: data.username,
        emailVerified: true,
      });
      expect(body.tokens).toMatchObject({ tokenType: 'Bearer' });
      expect(JSON.stringify(body)).not.toMatch(/password|argon2/i);
    });

    it('answers identically for an already registered email and tells the inbox owner', async () => {
      const existing = await createUser(app);
      outbox(app).clear();

      const res = await http()
        .post('/api/v1/auth/register')
        .send({ ...uniqueUserData('dup'), email: existing.email, password: DEFAULT_PASSWORD })
        .expect(202);

      expect(res.body).toEqual({ message: 'If the address can be used, an email is on its way.' });
      const mail = await outbox(app).waitFor((m) => m.to === existing.email);
      expect(mail.template).toBe('account-exists');
      expect(await prisma.user.count({ where: { email: existing.email } })).toBe(1);
    });

    it('rejects a taken username with 409 (usernames are public)', async () => {
      const existing = await createUser(app);
      const res = await http()
        .post('/api/v1/auth/register')
        .send({
          ...uniqueUserData('x'),
          username: existing.username.toUpperCase(),
          password: DEFAULT_PASSWORD,
        })
        .expect(409);
      expect(codeOf(res)).toBe('USERNAME_TAKEN');
    });

    it('validates input (422) without echoing the password', async () => {
      const res = await http()
        .post('/api/v1/auth/register')
        .send({
          email: 'not-an-email',
          username: 'no',
          displayName: '',
          password: 'short',
          role: 'ADMIN',
        })
        .expect(422);

      const fields = ((res.body as ErrorBody).error.details ?? []).map((d) => d.field);
      expect(fields).toEqual(
        expect.arrayContaining(['email', 'username', 'displayName', 'password', 'role']),
      );
      expect(res.text).not.toContain('short');
    });

    it('resend-verification answers 202 for unknown and already-verified emails without sending', async () => {
      const verified = await createUser(app);
      outbox(app).clear();

      await http()
        .post('/api/v1/auth/resend-verification')
        .send({ email: 'nobody@example.com' })
        .expect(202);
      await http()
        .post('/api/v1/auth/resend-verification')
        .send({ email: verified.email })
        .expect(202);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(outbox(app).sent).toHaveLength(0);
    });
  });

  describe('login', () => {
    it('returns the same 401 for an unknown email and a wrong password', async () => {
      const user = await createUser(app);

      const wrongPassword = await http()
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: 'wrong-password-123' });
      const unknownEmail = await http()
        .post('/api/v1/auth/login')
        .send({ email: 'ghost@example.com', password: 'wrong-password-123' });

      expect(wrongPassword.status).toBe(401);
      expect(unknownEmail.status).toBe(401);
      expect((wrongPassword.body as ErrorBody).error.message).toBe(
        (unknownEmail.body as ErrorBody).error.message,
      );
      expect(codeOf(wrongPassword)).toBe('INVALID_CREDENTIALS');
      expect(codeOf(unknownEmail)).toBe('INVALID_CREDENTIALS');
    });

    it('refuses suspended accounts (only after the correct password)', async () => {
      const user = await createUser(app);
      await prisma.user.update({ where: { id: user.id }, data: { status: 'SUSPENDED' } });

      const res = await http()
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password });
      expect(res.status).toBe(403);
      expect(codeOf(res)).toBe('ACCOUNT_SUSPENDED');
    });

    it('treats deactivated accounts as nonexistent', async () => {
      const user = await createUser(app);
      await prisma.user.update({ where: { id: user.id }, data: { status: 'DEACTIVATED' } });

      const res = await http()
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password });
      expect(codeOf(res)).toBe('INVALID_CREDENTIALS');
    });
  });

  describe('access tokens', () => {
    it('protects routes by default', async () => {
      const res = await http().get('/api/v1/auth/sessions').expect(401);
      expect(codeOf(res)).toBe('AUTH_REQUIRED');
      expect(res.headers['www-authenticate']).toBe('Bearer');
    });

    it('rejects tampered tokens', async () => {
      const user = await createUser(app);
      const [header, payload, signature] = user.accessToken.split('.');
      const forged = Buffer.from(
        JSON.stringify({
          ...JSON.parse(Buffer.from(String(payload), 'base64url').toString()),
          role: 'ADMIN',
        }),
      ).toString('base64url');

      const res = await http()
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${String(header)}.${forged}.${String(signature)}`)
        .expect(401);
      expect(codeOf(res)).toBe('INVALID_ACCESS_TOKEN');
    });
  });

  describe('refresh token rotation', () => {
    it('issues a new pair and consumes the old refresh token', async () => {
      const user = await createUser(app);

      const rotated = await http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: user.refreshToken })
        .expect(200);
      const tokens = rotated.body as AuthBody['tokens'];
      expect(tokens.refreshToken).not.toBe(user.refreshToken);
      await http().get('/api/v1/auth/sessions').set(bearer(tokens)).expect(200);

      // Replaying the consumed token right away (a benign race) fails without killing the session.
      const replay = await http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: user.refreshToken })
        .expect(401);
      expect(codeOf(replay)).toBe('REFRESH_TOKEN_REUSED');
      await http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: tokens.refreshToken })
        .expect(200);
    });

    it('revokes the whole session when a consumed token is replayed later (token theft)', async () => {
      const user = await createUser(app);
      const rotated = (
        await http()
          .post('/api/v1/auth/refresh')
          .send({ refreshToken: user.refreshToken })
          .expect(200)
      ).body as AuthBody['tokens'];
      // Pretend the rotation happened a minute ago (outside the concurrent-refresh grace window).
      await prisma.refreshToken.updateMany({
        where: { usedAt: { not: null } },
        data: { usedAt: new Date(Date.now() - 60_000) },
      });

      await http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: user.refreshToken })
        .expect(401);

      const accessAfter = await http()
        .get('/api/v1/auth/sessions')
        .set(bearer(rotated))
        .expect(401);
      expect(codeOf(accessAfter)).toBe('SESSION_REVOKED');
      const refreshAfter = await http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: rotated.refreshToken })
        .expect(401);
      expect(codeOf(refreshAfter)).toBe('INVALID_REFRESH_TOKEN');
      const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
      expect(session.revokedReason).toBe('REFRESH_TOKEN_REUSE');
    });

    it('rejects unknown refresh tokens', async () => {
      const res = await http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: 'x'.repeat(43) })
        .expect(401);
      expect(codeOf(res)).toBe('INVALID_REFRESH_TOKEN');
    });
  });

  describe('logout', () => {
    it('revokes the current session immediately (access and refresh)', async () => {
      const user = await createUser(app);

      await http().post('/api/v1/auth/logout').set(bearer(user)).expect(204);

      expect(codeOf(await http().get('/api/v1/auth/sessions').set(bearer(user)))).toBe(
        'SESSION_REVOKED',
      );
      expect(
        codeOf(await http().post('/api/v1/auth/refresh').send({ refreshToken: user.refreshToken })),
      ).toBe('INVALID_REFRESH_TOKEN');
    });

    it('logout-all signs out every device', async () => {
      const user = await createUser(app);
      const second = await login(app, user.email, user.password);

      await http().post('/api/v1/auth/logout-all').set(bearer(user)).expect(204);

      await http().get('/api/v1/auth/sessions').set(bearer(user)).expect(401);
      await http().get('/api/v1/auth/sessions').set(bearer(second.tokens)).expect(401);
    });
  });

  describe('sessions', () => {
    it('lists devices, marks the current one, and revokes another', async () => {
      const user = await createUser(app);
      const phone = await login(app, user.email, user.password, 'Phone');

      const list = await http().get('/api/v1/auth/sessions').set(bearer(user)).expect(200);
      const sessions = (
        list.body as { data: { id: string; current: boolean; deviceName: string | null }[] }
      ).data;
      expect(sessions).toHaveLength(2);
      expect(sessions.filter((s) => s.current)).toHaveLength(1);
      const phoneSession = sessions.find((s) => s.deviceName === 'Phone');
      expect(phoneSession).toBeDefined();

      await http()
        .delete(`/api/v1/auth/sessions/${String(phoneSession?.id)}`)
        .set(bearer(user))
        .expect(204);
      await http().get('/api/v1/auth/sessions').set(bearer(phone.tokens)).expect(401);
      await http().get('/api/v1/auth/sessions').set(bearer(user)).expect(200);
    });

    it("cannot revoke another user's session (404, not 403)", async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const bobSession = await prisma.session.findFirstOrThrow({ where: { userId: bob.id } });

      await http().delete(`/api/v1/auth/sessions/${bobSession.id}`).set(bearer(alice)).expect(404);
      await http().get('/api/v1/auth/sessions').set(bearer(bob)).expect(200);
    });
  });

  describe('password change', () => {
    it('keeps this device, signs out the others, and switches the password', async () => {
      const user = await createUser(app);
      const other = await login(app, user.email, user.password);
      const newPassword = 'a-brand-new-passphrase';

      await http()
        .post('/api/v1/auth/change-password')
        .set(bearer(user))
        .send({ currentPassword: user.password, newPassword })
        .expect(204);

      await http().get('/api/v1/auth/sessions').set(bearer(user)).expect(200);
      await http().get('/api/v1/auth/sessions').set(bearer(other.tokens)).expect(401);
      await http()
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password })
        .expect(401);
      await login(app, user.email, newPassword);
    });

    it('requires the current password', async () => {
      const user = await createUser(app);
      const res = await http()
        .post('/api/v1/auth/change-password')
        .set(bearer(user))
        .send({ currentPassword: 'not-my-password', newPassword: 'whatever-new-password' })
        .expect(403);
      expect(codeOf(res)).toBe('INVALID_CREDENTIALS');
    });

    it('refuses a "new" password equal to the current one', async () => {
      const user = await createUser(app);
      const res = await http()
        .post('/api/v1/auth/change-password')
        .set(bearer(user))
        .send({ currentPassword: user.password, newPassword: user.password })
        .expect(422);
      expect(codeOf(res)).toBe('PASSWORD_UNCHANGED');
    });

    it('upgrades a hash with weaker parameters on the next successful sign-in', async () => {
      const user = await createUser(app);
      // A hash from before the parameters were raised (8 MiB instead of 19 MiB).
      const salt = randomBytes(16);
      const weak = argon2Sync('argon2id', {
        message: user.password,
        nonce: salt,
        memory: 8192,
        passes: 2,
        parallelism: 1,
        tagLength: 32,
      });
      const b64 = (buffer: Buffer) => buffer.toString('base64').replace(/=+$/, '');
      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: `$argon2id$v=19$m=8192,t=2,p=1$${b64(salt)}$${b64(weak)}` },
      });

      await login(app, user.email, user.password);

      const { passwordHash } = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
      // The upgraded hash still verifies.
      await login(app, user.email, user.password);
    });
  });

  describe('password reset', () => {
    it('answers 202 whether or not the account exists; only real accounts get an email', async () => {
      await http()
        .post('/api/v1/auth/forgot-password')
        .send({ email: 'ghost@example.com' })
        .expect(202);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(outbox(app).sent).toHaveLength(0);
    });

    it('resets with a single-use token and ends every session', async () => {
      const user = await createUser(app);
      await http().post('/api/v1/auth/forgot-password').send({ email: user.email }).expect(202);
      const token = tokenFrom(
        await outbox(app).waitFor((m) => m.to === user.email && m.template === 'password-reset'),
      );
      const newPassword = 'reset-passphrase-9000';

      await http().post('/api/v1/auth/reset-password').send({ token, newPassword }).expect(204);

      await http().get('/api/v1/auth/sessions').set(bearer(user)).expect(401);
      await http()
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password })
        .expect(401);
      await login(app, user.email, newPassword);
      const again = await http()
        .post('/api/v1/auth/reset-password')
        .send({ token, newPassword: 'another-one-12345' })
        .expect(400);
      expect(codeOf(again)).toBe('INVALID_TOKEN');
    });

    it('confirms the email address of an unverified account (the link proves the inbox)', async () => {
      const user = await createUser(app);
      await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: null } });
      await http().post('/api/v1/auth/forgot-password').send({ email: user.email }).expect(202);
      const token = tokenFrom(await outbox(app).waitFor((m) => m.to === user.email));

      await http()
        .post('/api/v1/auth/reset-password')
        .send({ token, newPassword: 'verified-by-reset-1' })
        .expect(204);

      const { emailVerifiedAt } = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(emailVerifiedAt).not.toBeNull();
      await login(app, user.email, 'verified-by-reset-1');
    });

    it('invalidates older reset links when a new one is requested', async () => {
      const user = await createUser(app);
      await http().post('/api/v1/auth/forgot-password').send({ email: user.email }).expect(202);
      const first = tokenFrom(await outbox(app).waitFor((m) => m.to === user.email));
      outbox(app).clear();
      await http().post('/api/v1/auth/forgot-password').send({ email: user.email }).expect(202);
      await outbox(app).waitFor((m) => m.to === user.email);

      await http()
        .post('/api/v1/auth/reset-password')
        .send({ token: first, newPassword: 'stale-link-password' })
        .expect(400);
    });
  });
});
