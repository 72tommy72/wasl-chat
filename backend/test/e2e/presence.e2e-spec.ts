import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../../src/infrastructure/redis/redis.service';
import { PresenceService } from '../../src/realtime/presence.service';
import { bearer, createUser, login, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import {
  closeAllSockets,
  collect,
  connectSocket,
  emitAck,
  nextEvent,
  sleep,
} from '../utils/socket';
import { createTestApp } from '../utils/test-app';

interface Status {
  userId: string;
  online: boolean;
  lastSeenAt: string | null;
}

interface Typing {
  conversationId: string;
  userId: string;
  typing: boolean;
}

describe('Presence and typing (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  const openDirect = async (from: TestUser, to: TestUser): Promise<string> =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(from))
          .send({ type: 'DIRECT', userId: to.id })
      ).body as { id: string }
    ).id;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(prisma);
  });

  afterEach(() => {
    closeAllSockets();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('presence', () => {
    it('goes online with the first device and offline with the last, recording last seen', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      await openDirect(alice, bob);
      const bobSocket = await connectSocket(app, bob.accessToken);

      const initial = await emitAck<{ statuses: Status[] }>(bobSocket, 'presence.subscribe', {
        userIds: [alice.id],
      });
      expect(initial).toEqual({
        ok: true,
        data: { statuses: [{ userId: alice.id, online: false, lastSeenAt: null }] },
      });
      const updates = collect<Status>(bobSocket, 'presence.updated');

      const online = nextEvent<Status>(bobSocket, 'presence.updated');
      const phone = await connectSocket(app, alice.accessToken);
      expect(await online).toEqual({ userId: alice.id, online: true, lastSeenAt: null });

      const tabletLogin = await login(app, alice.email, alice.password, 'Tablet');
      const tablet = await connectSocket(app, tabletLogin.tokens.accessToken);
      const now = await emitAck<{ statuses: Status[] }>(bobSocket, 'presence.subscribe', {
        userIds: [alice.id],
      });
      expect(now.data?.statuses[0]?.online).toBe(true);

      phone.disconnect();
      await sleep(150);
      expect(updates).toHaveLength(1); // Still online on the tablet.

      const offline = nextEvent<Status>(bobSocket, 'presence.updated');
      tablet.disconnect();
      const status = await offline;
      expect(status).toMatchObject({ userId: alice.id, online: false });
      expect(status.lastSeenAt).not.toBeNull();
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
      expect(stored.lastSeenAt?.toISOString()).toBe(status.lastSeenAt);
    });

    it('only shows contacts without a block, and a block ends the subscription', async () => {
      const viewer = await createUser(app);
      const contact = await createUser(app);
      const stranger = await createUser(app);
      const blocker = await createUser(app);
      await openDirect(viewer, contact);
      await openDirect(viewer, blocker);
      await http().post(`/api/v1/users/${viewer.id}/block`).set(bearer(blocker)).expect(204);
      const socket = await connectSocket(app, viewer.accessToken);

      const res = await emitAck<{ statuses: Status[] }>(socket, 'presence.subscribe', {
        userIds: [contact.id, stranger.id, blocker.id],
      });
      expect(res.data?.statuses.map((s) => s.userId)).toEqual([contact.id]);

      // Blocking after subscribing stops the updates at once.
      const updates = collect<Status>(socket, 'presence.updated');
      await http().post(`/api/v1/users/${viewer.id}/block`).set(bearer(contact)).expect(204);
      await sleep(100);
      await connectSocket(app, contact.accessToken);
      await sleep(150);
      expect(updates).toEqual([]);

      const invalid = await emitAck(socket, 'presence.subscribe', { userIds: [] });
      expect(invalid).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    });

    it('keeps live sockets alive with the heartbeat, so the sweeper leaves them online', async () => {
      const user = await createUser(app);
      await connectSocket(app, user.accessToken);
      const redis = app.get(RedisService).client;
      const key = `presence:sockets:${user.id}`;
      const [socketId] = await redis.zrange(key, 0, 0);
      if (socketId === undefined) throw new Error('socket not registered');

      // Pretend the entry is about to expire; the heartbeat must push it forward again.
      await redis.zadd(key, Date.now() + 1_000, socketId);
      await redis.zadd('presence:online', Date.now() + 1_000, user.id);
      await app.get(PresenceService).refresh();

      expect(Number(await redis.zscore(key, socketId))).toBeGreaterThan(Date.now() + 30_000);
      expect(Number(await redis.zscore('presence:online', user.id))).toBeGreaterThan(
        Date.now() + 30_000,
      );
      expect(await redis.pttl(key)).toBeGreaterThan(60_000);
      const [status] = await app.get(PresenceService).statuses([user.id]);
      expect(status).toMatchObject({ online: true });
    });

    it('reports users of a crashed instance offline once their entries expire', async () => {
      const ghost = await createUser(app);
      const watcher = await createUser(app);
      await openDirect(ghost, watcher);
      const socket = await connectSocket(app, watcher.accessToken);
      await emitAck(socket, 'presence.subscribe', { userIds: [ghost.id] });

      // A socket registered by an instance that died 2 minutes ago and never disconnected it.
      const redis = app.get(RedisService).client;
      const expiredAt = Date.now() - 60_000;
      await redis.zadd(`presence:sockets:${ghost.id}`, expiredAt, 'socket-of-dead-instance');
      await redis.zadd('presence:online', expiredAt, ghost.id);
      await redis.del('presence:sweep-lock');

      const offline = nextEvent<Status>(socket, 'presence.updated');
      await app.get(PresenceService).sweep();
      expect(await offline).toMatchObject({ userId: ghost.id, online: false });
      expect(await redis.zscore('presence:online', ghost.id)).toBeNull();
    });
  });

  describe('typing', () => {
    it('broadcasts to the other members at most once per window, and stops', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const aliceSocket = await connectSocket(app, alice.accessToken);
      const aliceOther = await connectSocket(app, alice.accessToken);
      const bobSocket = await connectSocket(app, bob.accessToken);
      const bobSees = collect<Typing>(bobSocket, 'typing');
      const echo = collect<Typing>(aliceOther, 'typing');

      for (let index = 0; index < 5; index++) {
        expect(await emitAck(aliceSocket, 'typing.start', { conversationId: dm })).toEqual({
          ok: true,
          data: {},
        });
      }
      await sleep(100);
      expect(bobSees).toEqual([{ conversationId: dm, userId: alice.id, typing: true }]);

      await emitAck(aliceSocket, 'typing.stop', { conversationId: dm });
      await sleep(100);
      expect(bobSees.at(-1)).toEqual({ conversationId: dm, userId: alice.id, typing: false });

      // Repeated stops, and start/stop pairs inside the window, broadcast nothing more.
      for (let index = 0; index < 5; index++) {
        await emitAck(aliceSocket, 'typing.start', { conversationId: dm });
        await emitAck(aliceSocket, 'typing.stop', { conversationId: dm });
        await emitAck(aliceSocket, 'typing.stop', { conversationId: dm });
      }
      await sleep(100);
      expect(bobSees).toHaveLength(2);

      // Once the window has passed, the next start goes out again.
      await app.get(RedisService).client.del(`typing:{${dm}:${alice.id}}:throttle`);
      await emitAck(aliceSocket, 'typing.start', { conversationId: dm });
      await sleep(100);
      expect(bobSees).toHaveLength(3);
      expect(bobSees.at(-1)).toMatchObject({ typing: true });
      expect(echo).toEqual([]);
    });

    it('refuses non-members and blocked direct conversations', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, bob);
      const outsiderSocket = await connectSocket(app, outsider.accessToken);
      const aliceSocket = await connectSocket(app, alice.accessToken);

      expect(await emitAck(outsiderSocket, 'typing.start', { conversationId: dm })).toMatchObject({
        ok: false,
        error: { code: 'CONVERSATION_NOT_FOUND' },
      });
      await http().post(`/api/v1/users/${alice.id}/block`).set(bearer(bob)).expect(204);
      expect(await emitAck(aliceSocket, 'typing.start', { conversationId: dm })).toMatchObject({
        ok: false,
        error: { code: 'USER_BLOCKED' },
      });
    });
  });
});
