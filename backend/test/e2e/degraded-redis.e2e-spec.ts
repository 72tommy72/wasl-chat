import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { validateEnv, type EnvironmentVariables } from '../../src/config/env.validation';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../../src/infrastructure/redis/redis.service';
import { MAIL_TRANSPORT } from '../../src/mail/mail.types';
import type { MemoryMailTransport } from '../../src/mail/transports/memory-mail.transport';
import { bearer, createUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { closeAllSockets, connectSocket, emitAck, nextEvent, sleep } from '../utils/socket';
import { configWith, createTestApp, fakeLogger } from '../utils/test-app';

/**
 * Redis is a soft dependency: when it is unreachable the application must still boot, serve
 * requests, and report the situation through the health endpoints.
 */
describe('Application with Redis unreachable (e2e)', () => {
  let app: NestExpressApplication;
  const deadRedis = new RedisService(
    configWith({ REDIS_URL: 'redis://127.0.0.1:1' }),
    fakeLogger(),
  );

  beforeAll(async () => {
    app = await createTestApp({
      override: (builder) => builder.overrideProvider(RedisService).useValue(deadRedis),
    });
  }, 15_000);

  afterAll(async () => {
    await app.close();
    // Nest does not run lifecycle hooks of `useValue` overrides: stop its reconnect loop here.
    await deadRedis.onApplicationShutdown();
  });

  const http = () => request(app.getHttpServer());

  it('boots and stays alive', async () => {
    await http().get('/health').expect(200);
  });

  it('reports Redis as down with 503', async () => {
    const res = await http().get('/health/redis').expect(503);
    expect(res.body).toEqual({ status: 'down', latencyMs: 0, reason: 'unavailable' });
  });

  it('reports readiness as degraded but keeps answering 200', async () => {
    const res = await http().get('/health/ready').expect(200);
    expect(res.body).toMatchObject({
      status: 'degraded',
      checks: { database: { status: 'up' }, redis: { status: 'down', reason: 'unavailable' } },
    });
  });

  it('still reaches PostgreSQL', async () => {
    await http().get('/health/db').expect(200);
  });
});

/**
 * The whole of Redis down (sessions cache, rate limits, presence, typing, BullMQ, Socket.IO
 * adapter): the core of the product keeps working on one instance, and nothing that protects
 * accounts is weakened (ADR-0004).
 */
describe('Core journey with every Redis connection down (e2e)', () => {
  let app: NestExpressApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const env = validateEnv({ ...process.env, REDIS_URL: 'redis://127.0.0.1:1' });
    const config = {
      get: (key: keyof EnvironmentVariables) => env[key],
    } as unknown as ConfigService<EnvironmentVariables, true>;
    app = await createTestApp({
      override: (builder) => builder.overrideProvider(ConfigService).useValue(config),
    });
    await resetDatabase(app.get(PrismaService));
  }, 20_000);

  afterEach(() => {
    closeAllSockets();
  });

  afterAll(async () => {
    await app.close();
  });

  it('really has no Redis', async () => {
    await http().get('/health/redis').expect(503);
  });

  it('signs in, messages over REST and pushes over the socket', async () => {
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
    const bobSocket = await connectSocket(app, bob.accessToken);
    const pushed = nextEvent<{ message: { content: string } }>(bobSocket, 'message.created');

    await http()
      .post(`/api/v1/conversations/${dm}/messages`)
      .set(bearer(alice))
      .send({ clientMessageId: randomUUID(), content: 'still here' })
      .expect(201);
    expect((await pushed).message.content).toBe('still here');

    const typing = nextEvent<{ typing: boolean }>(bobSocket, 'typing');
    const aliceSocket = await connectSocket(app, alice.accessToken);
    expect(await emitAck(aliceSocket, 'typing.start', { conversationId: dm })).toMatchObject({
      ok: true,
    });
    expect(await typing).toMatchObject({ typing: true });
  });

  it('still ends sessions at once: a logged-out token is refused', async () => {
    const user = await createUser(app);
    await http().get('/api/v1/users/me').set(bearer(user)).expect(200);
    await http().post('/api/v1/auth/logout').set(bearer(user)).expect(204);
    await http().get('/api/v1/users/me').set(bearer(user)).expect(401);
  });

  it('runs background work in-process when the queues are unreachable', async () => {
    const user = await createUser(app);
    const outbox = app.get<MemoryMailTransport>(MAIL_TRANSPORT);
    const before = outbox.sent.length;
    await http().post('/api/v1/auth/forgot-password').send({ email: user.email }).expect(202);
    for (let attempt = 0; attempt < 50 && outbox.sent.length === before; attempt++) {
      await sleep(50);
    }
    expect(outbox.sent.slice(before).map((mail) => mail.to)).toEqual([user.email]);
  });
});
