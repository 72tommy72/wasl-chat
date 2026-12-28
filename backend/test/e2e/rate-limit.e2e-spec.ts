import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { RATE_LIMIT_OPTIONS } from '../../src/common/rate-limit/rate-limit.guard';
import { RedisService } from '../../src/infrastructure/redis/redis.service';
import { bearer, createUser, outbox, uniqueUserData } from '../utils/auth';
import { createTestPrisma, resetDatabase } from '../utils/database';
import { clearRateLimits, createTestApp } from '../utils/test-app';

/** Rate limiting is disabled for the other suites (they share one client IP); enabled here. */
describe('Rate limiting (e2e)', () => {
  let app: NestExpressApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const prisma = createTestPrisma();
    await resetDatabase(prisma);
    await prisma.$disconnect();
    app = await createTestApp({
      override: (builder) =>
        builder.overrideProvider(RATE_LIMIT_OPTIONS).useValue({ enabled: true }),
    });
  });

  beforeEach(async () => {
    await clearRateLimits(app);
  });

  afterAll(async () => {
    await clearRateLimits(app);
    await app.close();
  });

  it('limits failed sign-ins per account and IP without locking the owner out', async () => {
    const user = await createUser(app);
    const redis = app.get(RedisService).client;
    await redis.del(...(await redis.keys('rl:*')));
    // Let the test choose the client address (X-Forwarded-For), as behind a proxy.
    app.set('trust proxy', true);
    const from = (ip: string) => http().post('/api/v1/auth/login').set('X-Forwarded-For', ip);

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt++) {
      const res = await from('203.0.113.7').send({
        email: user.email,
        password: `wrong-${String(attempt)}-password`,
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
    expect(statuses[10]).toBe(429);

    // The attacker's address stays blocked, even with the right password and another casing...
    const blocked = await from('203.0.113.7').send({
      email: user.email.toUpperCase(),
      password: user.password,
    });
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({ error: { code: 'TOO_MANY_REQUESTS' } });

    // ...but the owner, signing in from elsewhere with the right password, is not locked out.
    await from('198.51.100.20').send({ email: user.email, password: user.password }).expect(200);

    // Successful sign-ins are never counted.
    for (let attempt = 0; attempt < 12; attempt++) {
      await from('198.51.100.21').send({ email: user.email, password: user.password }).expect(200);
    }
  });

  it('limits password reset requests per email', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push(
        (await http().post('/api/v1/auth/forgot-password').send({ email: 'target@example.com' }))
          .status,
      );
    }
    expect(statuses).toEqual([202, 202, 202, 429]);
  });

  it('limits edits, deletions and pin changes per user, whatever the message', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const dm = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(alice))
          .send({ type: 'DIRECT', userId: bob.id })
          .expect(201)
      ).body as { id: string }
    ).id;
    const message = (
      (
        await http()
          .post(`/api/v1/conversations/${dm}/messages`)
          .set(bearer(alice))
          .send({ clientMessageId: randomUUID(), content: 'v0' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const base = `/api/v1/conversations/${dm}/messages/${message}`;

    const edits: number[] = [];
    for (let index = 1; index <= 61; index++) {
      edits.push(
        (
          await http()
            .patch(base)
            .set(bearer(alice))
            .send({ content: `v${String(index)}` })
        ).status,
      );
    }
    expect(edits.slice(0, 60).every((status) => status === 200)).toBe(true);
    expect(edits[60]).toBe(429);
    // Deletions share the budget with edits.
    await http().delete(base).set(bearer(alice)).expect(429);

    const pins: number[] = [];
    for (let index = 0; index < 31; index++) {
      const res = await (
        index % 2 === 0 ? http().post(`${base}/pin`) : http().delete(`${base}/pin`)
      ).set(bearer(bob));
      pins.push(res.status);
    }
    expect(pins.slice(0, 30).every((status) => status === 204)).toBe(true);
    expect(pins[30]).toBe(429);
  });

  it('sends at most one "account already exists" email per address and hour', async () => {
    const owner = await createUser(app);
    const mail = outbox(app);
    mail.clear();
    for (let attempt = 0; attempt < 3; attempt++) {
      await http()
        .post('/api/v1/auth/register')
        .send({ ...uniqueUserData(), email: owner.email, password: 'someone-elses-password' })
        .expect(202);
    }
    await mail.waitFor((sent) => sent.template === 'account-exists');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mail.sent.filter((sent) => sent.template === 'account-exists')).toHaveLength(1);
  });

  it('stores hashed subjects only', async () => {
    await http().post('/api/v1/auth/forgot-password').send({ email: 'privacy@example.com' });
    const keys = await app.get(RedisService).client.keys('rl:*');

    expect(keys.length).toBeGreaterThan(0);
    expect(keys.join(' ')).not.toContain('privacy@example.com');
    expect(keys.join(' ')).not.toContain('127.0.0.1');
  });
});
