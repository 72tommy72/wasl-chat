import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { NestFactory } from '@nestjs/core';

import { AppModule } from '../../src/app.module';
import { MembershipCache } from '../../src/conversations/membership.cache';
import { RealtimeEmitter } from '../../src/realtime/realtime.emitter';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import {
  closeAllSockets,
  collect,
  connectSocket,
  disconnected,
  emitAck,
  nextEvent,
  sleep,
} from '../utils/socket';
import { createTestApp } from '../utils/test-app';

/**
 * Two API instances sharing PostgreSQL and Redis, as behind a load balancer: what happens on one
 * must reach sockets connected to the other (Socket.IO Redis adapter).
 */
describe('Realtime across instances (e2e)', () => {
  let a: NestExpressApplication;
  let b: NestExpressApplication;

  const openDirect = async (from: TestUser, to: TestUser): Promise<string> =>
    (
      (
        await request(a.getHttpServer())
          .post('/api/v1/conversations')
          .set(bearer(from))
          .send({ type: 'DIRECT', userId: to.id })
      ).body as { id: string }
    ).id;

  beforeAll(async () => {
    a = await createTestApp();
    b = await createTestApp();
    await resetDatabase(a.get(PrismaService));
  });

  afterEach(() => {
    closeAllSockets();
  });

  afterAll(async () => {
    await Promise.all([a.close(), b.close()]);
  });

  it('delivers a message sent on one instance to a socket on the other', async () => {
    const alice = await createUser(a);
    const bob = await createUser(a);
    const dm = await openDirect(alice, bob);
    const aliceOnA = await connectSocket(a, alice.accessToken);
    const bobOnB = await connectSocket(b, bob.accessToken);

    const received = nextEvent<{ message: { content: string } }>(bobOnB, 'message.created');
    const ack = await emitAck(aliceOnA, 'message.send', {
      conversationId: dm,
      clientMessageId: randomUUID(),
      content: 'across the cluster',
    });
    expect(ack.ok).toBe(true);
    expect((await received).message.content).toBe('across the cluster');
  });

  it('disconnects a revoked session wherever its socket is', async () => {
    const user = await createUser(a);
    const socketOnA = await connectSocket(a, user.accessToken);
    const gone = disconnected(socketOnA);
    const revoked = nextEvent(socketOnA, 'session.revoked');

    await request(b.getHttpServer()).post('/api/v1/auth/logout').set(bearer(user)).expect(204);

    expect(await revoked).toEqual({ reason: 'LOGOUT' });
    await gone;
  });

  it('shares presence between instances', async () => {
    const alice = await createUser(a);
    const bob = await createUser(a);
    await openDirect(alice, bob);
    const bobOnB = await connectSocket(b, bob.accessToken);
    await emitAck(bobOnB, 'presence.subscribe', { userIds: [alice.id] });

    const online = nextEvent<{ online: boolean }>(bobOnB, 'presence.updated');
    const aliceOnA = await connectSocket(a, alice.accessToken);
    expect((await online).online).toBe(true);
    const status = await emitAck<{ statuses: { online: boolean }[] }>(
      bobOnB,
      'presence.subscribe',
      {
        userIds: [alice.id],
      },
    );
    expect(status.data?.statuses[0]?.online).toBe(true);

    const offline = nextEvent<{ online: boolean }>(bobOnB, 'presence.updated');
    aliceOnA.disconnect();
    expect((await offline).online).toBe(false);
  });

  it('stops pushing to a member removed on another instance', async () => {
    const owner = await createUser(a);
    const bob = await createUser(a);
    const carol = await createUser(a);
    const group = (
      (
        await request(a.getHttpServer())
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'G', memberIds: [bob.id, carol.id] })
          .expect(201)
      ).body as { id: string }
    ).id;
    const bobOnB = await connectSocket(b, bob.accessToken);
    const carolOnB = await connectSocket(b, carol.accessToken);
    const send = (content: string) =>
      request(a.getHttpServer())
        .post(`/api/v1/conversations/${group}/messages`)
        .set(bearer(owner))
        .send({ clientMessageId: randomUUID(), content })
        .expect(201);

    // Warm the member-list cache with Carol in it.
    const first = nextEvent(carolOnB, 'message.created');
    await send('before');
    await first;

    await request(b.getHttpServer())
      .delete(`/api/v1/conversations/${group}/members/${carol.id}`)
      .set(bearer(owner))
      .expect(204);
    const leaked = collect(carolOnB, 'message.created');
    const bobGets = nextEvent(bobOnB, 'message.created');
    await send('after');
    await bobGets;
    await sleep(150);
    expect(leaked).toEqual([]);
  });

  it('never refills the member cache with a list read before an invalidation', async () => {
    const cache = a.get(MembershipCache);
    const conversationId = randomUUID();
    let loads = 0;

    // A slow reader: the membership changes (and is invalidated) while it loads.
    const stale = await cache.memberIds(conversationId, async () => {
      loads += 1;
      await b.get(MembershipCache).invalidate(conversationId);
      return ['removed-user'];
    });
    expect(stale).toEqual(['removed-user']);

    const fresh = await cache.memberIds(conversationId, () => {
      loads += 1;
      return Promise.resolve(['current-user']);
    });
    expect(fresh).toEqual(['current-user']);
    // The second read was cached: no third load.
    expect(await cache.memberIds(conversationId, () => Promise.resolve(['unused']))).toEqual([
      'current-user',
    ]);
    expect(loads).toBe(2);
  });

  it('delivers events raised in a worker process (no Socket.IO server) to API sockets', async () => {
    const bob = await createUser(a);
    const bobOnA = await connectSocket(a, bob.accessToken);
    // What dist/worker.js boots: the application modules without HTTP or WebSocket servers.
    const worker = await NestFactory.createApplicationContext(AppModule, { logger: false });
    try {
      await worker.init();
      await sleep(200); // the emitter connects to Redis at bootstrap
      const received = nextEvent(bobOnA, 'conversation.updated');
      worker.get(RealtimeEmitter).toUsers([bob.id], 'conversation.updated', {
        conversationId: 'from-worker',
        changes: ['title'],
      });
      expect(await received).toEqual({ conversationId: 'from-worker', changes: ['title'] });
    } finally {
      await worker.close();
    }
  });
});
