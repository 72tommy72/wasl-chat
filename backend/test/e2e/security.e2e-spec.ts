import { randomUUID } from 'node:crypto';

import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { JWT_AUDIENCE, JWT_ISSUER } from '../../src/auth/token.service';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { createTestApp } from '../utils/test-app';

interface ErrorBody {
  error: { code: string; message: string; details?: { field?: string }[] };
}
const codeOf = (res: request.Response): string => (res.body as ErrorBody).error.code;

/**
 * Cross-cutting attacks on the HTTP surface. Feature suites cover authorization per feature;
 * this one checks what every endpoint inherits: input handling, error hygiene, headers, tokens.
 * See docs/security.md for the threat model.
 */
describe('Security hardening (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  let alice: TestUser;
  let dm: string;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(prisma);
    alice = await createUser(app);
    const bob = await createUser(app);
    dm = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(alice))
          .send({ type: 'DIRECT', userId: bob.id })
          .expect(201)
      ).body as { id: string }
    ).id;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('input handling', () => {
    it('rejects prototype pollution payloads instead of merging them', async () => {
      for (const raw of [
        '{"__proto__":{"isAdmin":true},"displayName":"x"}',
        '{"constructor":{"prototype":{"isAdmin":true}},"displayName":"x"}',
      ]) {
        const res = await http()
          .patch('/api/v1/users/me')
          .set(bearer(alice))
          .set('Content-Type', 'application/json')
          .send(raw);
        expect(res.status).toBe(422);
        expect(codeOf(res)).toBe('VALIDATION_FAILED');
      }
      expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
      expect(Object.prototype).not.toHaveProperty('isAdmin');
    });

    it('rejects repeated query parameters (HTTP parameter pollution)', async () => {
      for (const query of [
        'limit=10&limit=20',
        'cursor=a&cursor=b',
        'limit[]=10',
        'limit[$gt]=1',
      ]) {
        const res = await http()
          .get(`/api/v1/conversations/${dm}/messages?${query}`)
          .set(bearer(alice));
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
      }
      const search = await http().get('/api/v1/search/users?q=ab&q=cd').set(bearer(alice));
      expect(search.status).toBe(422);
    });

    it('refuses mass assignment of server-owned fields', async () => {
      for (const body of [
        { status: 'ACTIVE' },
        { role: 'ADMIN' },
        { email: 'new@example.com' },
        { id: randomUUID() },
        { emailVerifiedAt: new Date().toISOString() },
      ]) {
        const res = await http().patch('/api/v1/users/me').set(bearer(alice)).send(body);
        expect(res.status).toBe(422);
      }
      const forged = await http()
        .post(`/api/v1/conversations/${dm}/messages`)
        .set(bearer(alice))
        .send({ clientMessageId: randomUUID(), content: 'hi', senderId: randomUUID(), seq: 1 });
      expect(forged.status).toBe(422);
    });

    it('refuses oversized JSON bodies before parsing them', async () => {
      const res = await http()
        .post(`/api/v1/conversations/${dm}/messages`)
        .set(bearer(alice))
        .send({ clientMessageId: randomUUID(), content: 'x'.repeat(2 * 1024 * 1024) });
      expect(res.status).toBe(413);
    });

    it('treats injection-shaped input as plain data', async () => {
      const payload = "'; DROP TABLE messages; -- %_\\ <script>alert(1)</script>";
      const sent = await http()
        .post(`/api/v1/conversations/${dm}/messages`)
        .set(bearer(alice))
        .send({ clientMessageId: randomUUID(), content: payload })
        .expect(201);
      expect((sent.body as { content: string }).content).toBe(payload);
      const found = await http()
        .get(`/api/v1/search/messages?q=${encodeURIComponent('%_\\')}`)
        .set(bearer(alice))
        .expect(200);
      expect((found.body as { data: unknown[] }).data).toHaveLength(1);
      expect(await prisma.message.count()).toBeGreaterThan(0);
    });

    it('does not let path parameters escape their resource', async () => {
      for (const path of [
        '/api/v1/avatars/..%2F..%2F.env',
        '/api/v1/avatars/%2e%2e%2fpackage.json',
        '/api/v1/avatars/x.webp%00.png',
      ]) {
        const res = await http().get(path);
        expect([400, 404, 422]).toContain(res.status);
      }
      await http().get('/api/v1/attachments/..%2F..%2Fetc%2Fpasswd/content').expect(400);
    });
  });

  describe('tokens', () => {
    it('refuses tokens signed with another key, the "none" algorithm, or for another audience', async () => {
      const header = (alg: string) =>
        Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
      const claims = Buffer.from(
        JSON.stringify({
          sub: alice.id,
          sid: randomUUID(),
          iss: JWT_ISSUER,
          aud: JWT_AUDIENCE,
          exp: Math.floor(Date.now() / 1000) + 600,
        }),
      ).toString('base64url');
      const forged = [
        `${header('none')}.${claims}.`,
        new JwtService().sign(
          { sub: alice.id, sid: randomUUID() },
          { secret: 'w'.repeat(64), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, expiresIn: 600 },
        ),
        `${header('HS256')}.${claims}.${'A'.repeat(43)}`,
      ];
      for (const token of forged) {
        const res = await http().get('/api/v1/users/me').set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(401);
      }
    });
  });

  describe('responses', () => {
    it('never exposes stack traces, SQL or internals in errors', async () => {
      const responses = [
        await http()
          .post('/api/v1/auth/login')
          .set('Content-Type', 'application/json')
          .send('{"email": '),
        await http().get(`/api/v1/conversations/${randomUUID()}`).set(bearer(alice)),
        await http().get('/api/v1/conversations/not-a-uuid').set(bearer(alice)),
        await http().get('/api/v1/nope'),
      ];
      for (const res of responses) {
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.text).not.toMatch(/at \w+ \(|node_modules|prisma|SELECT |stack/i);
        expect(res.body).toMatchObject({ error: { code: expect.any(String) as string } });
      }
    });

    it('sends security headers and no framework fingerprint', async () => {
      const res = await http().get('/health').expect(200);
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBeDefined();
      expect(res.headers['strict-transport-security']).toBeDefined();
      expect(res.headers['x-request-id']).toMatch(/^[\w-]+$/);
    });

    it('does not reveal whether an email is registered', async () => {
      const unknown = await http()
        .post('/api/v1/auth/login')
        .send({ email: `nobody-${randomUUID()}@example.com`, password: 'whatever-password-1' });
      const wrongPassword = await http()
        .post('/api/v1/auth/login')
        .send({ email: alice.email, password: 'whatever-password-1' });
      expect(unknown.status).toBe(401);
      expect(wrongPassword.status).toBe(401);
      const same = (res: request.Response) => ({
        status: res.status,
        code: codeOf(res),
        message: (res.body as ErrorBody).error.message,
      });
      expect(same(unknown)).toEqual(same(wrongPassword));

      const forgotUnknown = await http()
        .post('/api/v1/auth/forgot-password')
        .send({ email: `nobody-${randomUUID()}@example.com` });
      const forgotKnown = await http()
        .post('/api/v1/auth/forgot-password')
        .send({ email: alice.email });
      expect(forgotUnknown.status).toBe(forgotKnown.status);
      expect(forgotUnknown.text).toBe(forgotKnown.text);
    });
  });
});
