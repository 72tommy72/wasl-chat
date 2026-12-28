import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Job } from 'bullmq';
import request from 'supertest';

import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { JobQueues } from '../../src/jobs/job-queues.service';
import { PushService } from '../../src/push/push.service';
import { PushTransport } from '../../src/push/push.types';
import type { MemoryPushTransport } from '../../src/push/transports/memory-push.transport';
import { bearer, createUser, login, type TestUser } from '../utils/auth';
import { eventually, sessionIdOf } from '../utils/eventually';
import { createTestApp } from '../utils/test-app';

const ROUTE = '/api/v1/auth/sessions/current/push-token';

describe('Push notifications (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let transport: MemoryPushTransport;
  let push: PushService;
  const http = () => request(app.getHttpServer());

  const register = (user: { accessToken: string }, token: string, platform = 'ANDROID') =>
    http().put(ROUTE).set(bearer(user)).send({ token, platform });

  const directConversation = async (a: TestUser, b: TestUser) =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(a))
          .send({ type: 'DIRECT', userId: b.id })
          .expect(201)
      ).body as { id: string }
    ).id;

  const send = async (user: TestUser, conversationId: string) =>
    (
      await http()
        .post(`/api/v1/conversations/${conversationId}/messages`)
        .set(bearer(user))
        .send({ clientMessageId: randomUUID(), content: 'private words' })
        .expect(201)
    ).body as { id: string };

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    transport = app.get<PushTransport, MemoryPushTransport>(PushTransport);
    push = app.get(PushService);
  });

  afterAll(async () => {
    await app.close();
  });

  it('registers, replaces and removes the token of the calling device', async () => {
    const user = await createUser(app);
    await http().put(ROUTE).send({ token: 't', platform: 'IOS' }).expect(401);
    for (const body of [
      { token: 'tok', platform: 'BLACKBERRY' },
      { token: 'has space', platform: 'IOS' },
      { token: 'x'.repeat(513), platform: 'IOS' },
      { token: '', platform: 'IOS' },
      { platform: 'IOS' },
    ]) {
      await http().put(ROUTE).set(bearer(user)).send(body).expect(422);
    }

    await register(user, `first-${user.id}`, 'IOS').expect(204);
    await register(user, `second-${user.id}`, 'IOS').expect(204);
    const rows = await prisma.pushDevice.findMany({ where: { userId: user.id } });
    expect(rows).toEqual([
      expect.objectContaining({
        sessionId: sessionIdOf(user),
        token: `second-${user.id}`,
        platform: 'IOS',
      }),
    ]);

    await http().delete(ROUTE).set(bearer(user)).expect(204);
    await http().delete(ROUTE).set(bearer(user)).expect(204);
    expect(await prisma.pushDevice.count({ where: { userId: user.id } })).toBe(0);
  });

  it('moves a token to the account that registered it last', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const token = `shared-device-${alice.id}`;
    await register(alice, token).expect(204);
    await register(bob, token).expect(204);

    expect(await prisma.pushDevice.findMany({ where: { token } })).toEqual([
      expect.objectContaining({ userId: bob.id, sessionId: sessionIdOf(bob) }),
    ]);
  });

  it('pushes a new message to every offline device of the recipient, ids only', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const bobPhone = { accessToken: bob.accessToken };
    const bobTablet = {
      accessToken: (await login(app, bob.email, bob.password)).tokens.accessToken,
    };
    await register(bobPhone, `phone-${bob.id}`, 'ANDROID').expect(204);
    await register(bobTablet, `tablet-${bob.id}`, 'IOS').expect(204);
    await register(alice, `alice-${alice.id}`).expect(204);

    const conversationId = await directConversation(alice, bob);
    const message = await send(alice, conversationId);

    for (const token of [`phone-${bob.id}`, `tablet-${bob.id}`]) {
      const [delivered] = await eventually(() => {
        const pushes = transport.to(token).filter((p) => p.message.messageId === message.id);
        return Promise.resolve(pushes.length > 0 ? pushes : null);
      });
      expect(delivered?.message).toEqual({
        type: 'NEW_MESSAGE',
        conversationId,
        messageId: message.id,
      });
      expect(JSON.stringify(delivered)).not.toContain('private words');
    }
    // Never to the sender.
    expect(transport.to(`alice-${alice.id}`)).toEqual([]);
  });

  it('stops pushing to a device once it signs out', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const token = `signed-out-${bob.id}`;
    await register(bob, token).expect(204);
    await http().post('/api/v1/auth/logout').set(bearer(bob)).expect(204);
    await eventually(async () =>
      (await prisma.pushDevice.count({ where: { token } })) === 0 ? true : null,
    );

    const conversationId = await directConversation(alice, bob);
    await send(alice, conversationId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(transport.to(token)).toEqual([]);
  });

  it('never pushes to a revoked session, even if its row is still there', async () => {
    const bob = await createUser(app);
    const token = `stale-${bob.id}`;
    await register(bob, token).expect(204);
    // Bypass the revocation event, as if the cleanup had not run yet.
    await prisma.session.update({
      where: { id: sessionIdOf(bob) },
      data: { revokedAt: new Date(), revokedReason: 'REVOKED_BY_USER' },
    });

    await push.deliver({
      userId: bob.id,
      type: 'GROUP_INVITATION',
      conversationId: randomUUID(),
      messageId: null,
    });
    expect(transport.to(token)).toEqual([]);
  });

  it('deletes dead tokens and retries only the devices that failed temporarily', async () => {
    const bob = await createUser(app);
    const sessions = [
      bob,
      { accessToken: (await login(app, bob.email, bob.password)).tokens.accessToken },
      { accessToken: (await login(app, bob.email, bob.password)).tokens.accessToken },
    ];
    const [dead, busy, fine] = ['dead', 'busy', 'fine'].map((name) => `${name}-${bob.id}`);
    for (const [index, token] of [dead, busy, fine].entries()) {
      await register(sessions[index] ?? bob, token ?? '').expect(204);
    }
    transport.respond(dead ?? '', 'invalid-token');
    transport.respond(busy ?? '', 'retry');
    const busyDevice = await prisma.pushDevice.findUniqueOrThrow({ where: { token: busy ?? '' } });

    const data = {
      userId: bob.id,
      type: 'MENTION' as const,
      conversationId: randomUUID(),
      messageId: randomUUID(),
    };
    const job = { updateData: jest.fn().mockResolvedValue(undefined) } as unknown as Job;
    await expect(push.deliver(data, job)).rejects.toThrow('1 push deliveries will be retried');

    expect(job.updateData).toHaveBeenCalledWith({ ...data, deviceIds: [busyDevice.id] });
    expect(await prisma.pushDevice.count({ where: { token: dead ?? '' } })).toBe(0);
    expect(transport.to(fine ?? '')).toHaveLength(1);

    // The retry (what BullMQ runs with the updated data) reaches the busy device only.
    transport.respond(busy ?? '', 'delivered');
    await push.deliver({ ...data, deviceIds: [busyDevice.id] }, job);
    expect(transport.to(busy ?? '').map(({ outcome }) => outcome)).toEqual(['retry', 'delivered']);
    expect(transport.to(fine ?? '')).toHaveLength(1);
  });

  it('runs deliveries through the durable push queue', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    await register(bob, `queued-${bob.id}`).expect(204);
    const conversationId = await directConversation(alice, bob);
    const message = await send(alice, conversationId);

    await eventually(() =>
      Promise.resolve(transport.to(`queued-${bob.id}`).length > 0 ? true : null),
    );
    const queued = await app
      .get(JobQueues)
      .queue('push')
      .getJob(`push-NEW_MESSAGE-${message.id}-${bob.id}`);
    expect(queued?.name).toBe('deliver');
  });
});
