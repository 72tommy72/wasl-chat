import { randomUUID } from 'node:crypto';

import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { SessionCache } from '../../src/auth/session.cache';
import { JWT_AUDIENCE, JWT_ISSUER } from '../../src/auth/token.service';
import { RATE_LIMIT_OPTIONS } from '../../src/common/rate-limit/rate-limit.guard';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../../src/infrastructure/redis/redis.service';
import { MAX_SOCKETS_PER_USER } from '../../src/realtime/realtime.gateway';
import { bearer, createUser, login, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import {
  closeAllSockets,
  collect,
  type AckBody,
  connectError,
  connectSocket,
  disconnected,
  emitAck,
  nextEvent,
  sleep,
} from '../utils/socket';
import { clearRateLimits, createTestApp } from '../utils/test-app';

interface PushedMessage {
  message: { id: string; seq: number; content: string | null; clientMessageId: string | null };
}

describe('Realtime gateway (e2e)', () => {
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

  describe('handshake', () => {
    it('accepts a valid access token in the auth payload or the Authorization header', async () => {
      const user = await createUser(app);
      const viaAuth = await connectSocket(app, user.accessToken);
      expect(viaAuth.connected).toBe(true);
      const viaHeader = await connectSocket(app, undefined, {
        extraHeaders: { Authorization: `Bearer ${user.accessToken}` },
      });
      expect(viaHeader.connected).toBe(true);
    });

    it('refuses missing, invalid, query-string and revoked tokens with the HTTP error codes', async () => {
      const user = await createUser(app);

      expect((await connectError(app, undefined)).data?.code).toBe('AUTH_REQUIRED');
      expect((await connectError(app, 'not.a.jwt')).data?.code).toBe('INVALID_ACCESS_TOKEN');
      // Tokens in URLs leak into logs: not accepted.
      expect(
        (await connectError(app, undefined, { query: { token: user.accessToken } })).data?.code,
      ).toBe('AUTH_REQUIRED');

      await http().post('/api/v1/auth/logout').set(bearer(user)).expect(204);
      expect((await connectError(app, user.accessToken)).data?.code).toBe('SESSION_REVOKED');
    });

    it('refuses an expired token, and disconnects a socket when its token expires', async () => {
      const user = await createUser(app);
      const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
      const sign = (expiresIn: number) =>
        app
          .get(JwtService)
          .signAsync(
            { sub: user.id, sid: session.id, role: 'USER', typ: 'access' },
            { algorithm: 'HS256', expiresIn, issuer: JWT_ISSUER, audience: JWT_AUDIENCE },
          );

      expect((await connectError(app, await sign(-10))).data?.code).toBe('ACCESS_TOKEN_EXPIRED');

      const socket = await connectSocket(app, await sign(1));
      const expired = nextEvent(socket, 'auth.expired', 3_000);
      const gone = disconnected(socket, 3_000);
      await expired;
      expect(await gone).toBe('io server disconnect');
    });

    it('refuses browser origins outside the CORS allowlist', async () => {
      const user = await createUser(app);
      const refused = await connectError(app, user.accessToken, {
        extraHeaders: { Origin: 'https://evil.example' },
      });
      expect(refused).toBeInstanceOf(Error);
      const allowed = await connectSocket(app, user.accessToken, {
        extraHeaders: { Origin: 'http://allowed.example' },
      });
      expect(allowed.connected).toBe(true);
    });
  });

  describe('messages', () => {
    it('sends over the socket: ack after persistence, push to every device of every member', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, bob);
      const aliceSecondDevice = await login(app, alice.email, alice.password, 'Tablet');

      const aliceSocket = await connectSocket(app, alice.accessToken);
      const aliceTablet = await connectSocket(app, aliceSecondDevice.tokens.accessToken);
      const bobSocket = await connectSocket(app, bob.accessToken);
      const outsiderSocket = await connectSocket(app, outsider.accessToken);
      const leaked = collect(outsiderSocket, 'message.created');

      const toBob = nextEvent<PushedMessage>(bobSocket, 'message.created');
      const toTablet = nextEvent<PushedMessage>(aliceTablet, 'message.created');
      const clientMessageId = randomUUID();
      const ack = await emitAck<{ message: { id: string; seq: number }; created: boolean }>(
        aliceSocket,
        'message.send',
        { conversationId: dm, clientMessageId, content: 'Hi over WS' },
      );

      expect(ack).toMatchObject({ ok: true, data: { created: true, message: { seq: 1 } } });
      const stored = await prisma.message.findUniqueOrThrow({
        where: { id: ack.data?.message.id ?? '' },
      });
      expect(stored.content).toBe('Hi over WS');

      const bobGot = await toBob;
      expect(bobGot.message).toMatchObject({ id: stored.id, content: 'Hi over WS' });
      expect(bobGot.message.clientMessageId).toBeNull();
      // Alice's other device can match its optimistic placeholder by clientMessageId.
      expect((await toTablet).message.clientMessageId).toBe(clientMessageId);

      await sleep(100);
      expect(leaked).toEqual([]);
    });

    it('shares idempotency with REST: a retry over either transport is not a new message', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const socket = await connectSocket(app, alice.accessToken);
      const clientMessageId = randomUUID();

      await http()
        .post(`/api/v1/conversations/${dm}/messages`)
        .set(bearer(alice))
        .send({ clientMessageId, content: 'once' })
        .expect(201);
      const retry = await emitAck(socket, 'message.send', {
        conversationId: dm,
        clientMessageId,
        content: 'once',
      });
      expect(retry).toMatchObject({ ok: true, data: { created: false } });
      const conflict = await emitAck(socket, 'message.send', {
        conversationId: dm,
        clientMessageId,
        content: 'different',
      });
      expect(conflict).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_KEY_REUSED' } });
      expect(await prisma.message.count({ where: { conversationId: dm } })).toBe(1);
    });

    it('acknowledges invalid or unauthorized events with errors, never crashing the socket', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, bob);
      const socket = await connectSocket(app, outsider.accessToken);

      const invalid = await emitAck(socket, 'message.send', { conversationId: 'nope', content: 1 });
      expect(invalid.ok).toBe(false);
      expect(invalid.error?.code).toBe('VALIDATION_FAILED');
      expect(invalid.error?.details?.map((d) => d.field)).toEqual(
        expect.arrayContaining(['conversationId', 'clientMessageId', 'content']),
      );

      for (const payload of ['text', 42, null, [1, 2]]) {
        const res = await emitAck(socket, 'message.send', payload);
        expect(res).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
      }
      const mass = await emitAck(socket, 'message.send', {
        conversationId: dm,
        clientMessageId: randomUUID(),
        content: 'x',
        senderId: alice.id,
      });
      expect(mass).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

      const notMember = await emitAck(socket, 'message.send', {
        conversationId: dm,
        clientMessageId: randomUUID(),
        content: 'let me in',
      });
      expect(notMember).toMatchObject({ ok: false, error: { code: 'CONVERSATION_NOT_FOUND' } });
      expect(socket.connected).toBe(true);
      expect(await prisma.message.count({ where: { conversationId: dm } })).toBe(0);
    });

    it('pushes REST sends, edits and deletions to the other members', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const aliceSocket = await connectSocket(app, alice.accessToken);
      const bobSocket = await connectSocket(app, bob.accessToken);

      const created = nextEvent<PushedMessage>(bobSocket, 'message.created');
      const sent = await http()
        .post(`/api/v1/conversations/${dm}/messages`)
        .set(bearer(alice))
        .send({ clientMessageId: randomUUID(), content: 'via REST' })
        .expect(201);
      const messageId = (sent.body as { id: string }).id;
      expect((await created).message.id).toBe(messageId);

      const updated = nextEvent<PushedMessage>(bobSocket, 'message.updated');
      const editAck = await emitAck(aliceSocket, 'message.edit', {
        conversationId: dm,
        messageId,
        content: 'via WS, edited',
      });
      expect(editAck).toMatchObject({ ok: true, data: { message: { content: 'via WS, edited' } } });
      expect((await updated).message.content).toBe('via WS, edited');

      const deleted = nextEvent<{ messageId: string; seq: number }>(bobSocket, 'message.deleted');
      expect(
        await emitAck(aliceSocket, 'message.delete', { conversationId: dm, messageId }),
      ).toEqual({ ok: true, data: {} });
      expect(await deleted).toEqual({ conversationId: dm, messageId, seq: 1 });

      const notMine = await emitAck(bobSocket, 'message.edit', {
        conversationId: dm,
        messageId,
        content: 'nope',
      });
      expect(notMine.ok).toBe(false);
    });
  });

  describe('sessions and membership', () => {
    it('disconnects exactly the devices whose session ended', async () => {
      const user = await createUser(app);
      const phone = await login(app, user.email, user.password, 'Phone');
      const laptop = await connectSocket(app, user.accessToken);
      const phoneSocket = await connectSocket(app, phone.tokens.accessToken);
      const phoneEvents = collect(phoneSocket, 'session.revoked');

      const revoked = nextEvent<{ reason: string }>(laptop, 'session.revoked');
      const gone = disconnected(laptop);
      await http().post('/api/v1/auth/logout').set(bearer(user)).expect(204);

      expect(await revoked).toEqual({ reason: 'LOGOUT' });
      await gone;
      await sleep(100);
      expect(phoneSocket.connected).toBe(true);
      expect(phoneEvents).toEqual([]);
    });

    it('re-checks the session on every event', async () => {
      const user = await createUser(app);
      const dm = await openDirect(user, await createUser(app));
      const socket = await connectSocket(app, user.accessToken);
      // Revoked behind the gateway's back (no event): the per-event check still catches it.
      const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
      await prisma.session.update({
        where: { id: session.id },
        data: { revokedAt: new Date(), revokedReason: 'LOGOUT' },
      });
      await app.get(SessionCache).invalidate([session.id]);

      const ack = await emitAck(socket, 'message.send', {
        conversationId: dm,
        clientMessageId: randomUUID(),
        content: 'after logout',
      });
      expect(ack).toMatchObject({ ok: false, error: { code: 'SESSION_REVOKED' } });
      await disconnected(socket);
      expect(await prisma.message.count({ where: { conversationId: dm } })).toBe(0);
    });

    it('tells members about membership changes, including the removed member', async () => {
      const owner = await createUser(app);
      const bob = await createUser(app);
      const carol = await createUser(app);
      const group = (
        (
          await http()
            .post('/api/v1/conversations')
            .set(bearer(owner))
            .send({ type: 'GROUP', title: 'Team', memberIds: [bob.id] })
            .expect(201)
        ).body as { id: string }
      ).id;
      const bobSocket = await connectSocket(app, bob.accessToken);
      const carolSocket = await connectSocket(app, carol.accessToken);

      const bobSeesAdd = nextEvent(bobSocket, 'conversation.members-added');
      const carolSeesAdd = nextEvent(carolSocket, 'conversation.members-added');
      await http()
        .post(`/api/v1/conversations/${group}/members`)
        .set(bearer(owner))
        .send({ userIds: [carol.id] })
        .expect(200);
      expect(await bobSeesAdd).toEqual({ conversationId: group, userIds: [carol.id] });
      expect(await carolSeesAdd).toEqual({ conversationId: group, userIds: [carol.id] });

      const carolSeesRemoval = nextEvent(carolSocket, 'conversation.member-removed');
      await http()
        .delete(`/api/v1/conversations/${group}/members/${carol.id}`)
        .set(bearer(owner))
        .expect(204);
      expect(await carolSeesRemoval).toEqual({
        conversationId: group,
        userId: carol.id,
        reason: 'removed',
      });

      // Once removed, Carol no longer receives the group's messages.
      const leaked = collect(carolSocket, 'message.created');
      const bobGets = nextEvent(bobSocket, 'message.created');
      await http()
        .post(`/api/v1/conversations/${group}/messages`)
        .set(bearer(owner))
        .send({ clientMessageId: randomUUID(), content: 'members only' })
        .expect(201);
      await bobGets;
      await sleep(100);
      expect(leaked).toEqual([]);
    });
  });
});

describe('Realtime gateway rate limits (e2e)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createTestApp({
      override: (builder) =>
        builder.overrideProvider(RATE_LIMIT_OPTIONS).useValue({ enabled: true }),
    });
  });

  beforeEach(async () => {
    await clearRateLimits(app);
  });

  afterEach(() => {
    closeAllSockets();
  });

  afterAll(async () => {
    await clearRateLimits(app);
    await app.close();
  });

  it('shares the per-user send budget with REST', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const dm = (
      (
        await request(app.getHttpServer())
          .post('/api/v1/conversations')
          .set(bearer(alice))
          .send({ type: 'DIRECT', userId: bob.id })
      ).body as { id: string }
    ).id;
    const socket = await connectSocket(app, alice.accessToken);

    for (let index = 0; index < 15; index++) {
      await request(app.getHttpServer())
        .post(`/api/v1/conversations/${dm}/messages`)
        .set(bearer(alice))
        .send({ clientMessageId: randomUUID(), content: 'rest' })
        .expect(201);
    }
    const results = [];
    for (let index = 0; index < 16; index++) {
      results.push(
        await emitAck(socket, 'message.send', {
          conversationId: dm,
          clientMessageId: randomUUID(),
          content: 'ws',
        }),
      );
    }
    // 30 per 10 seconds in total: 15 over REST + 15 over WS, then refused.
    expect(results.filter((r) => r.ok)).toHaveLength(15);
    expect(results.at(-1)).toMatchObject({ ok: false, error: { code: 'TOO_MANY_REQUESTS' } });
  });

  it(`caps concurrent connections at ${String(MAX_SOCKETS_PER_USER)} per account, across instances`, async () => {
    const user = await createUser(app);
    const redis = app.get(RedisService).client;
    // Sockets of this account on other instances, still alive.
    const alive = Date.now() + 60_000;
    for (let index = 0; index < MAX_SOCKETS_PER_USER; index++) {
      await redis.zadd(`presence:sockets:${user.id}`, alive, `elsewhere-${String(index)}`);
    }

    const refused = await connectError(app, user.accessToken);
    expect(refused.data).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(refused.message).toMatch(/connections per account/);

    await redis.zrem(`presence:sockets:${user.id}`, 'elsewhere-0');
    await connectSocket(app, user.accessToken);
  });

  it('bounds client events per user across all of their sockets', async () => {
    const user = await createUser(app);
    const sockets = await Promise.all([0, 1, 2].map(() => connectSocket(app, user.accessToken)));
    const results: AckBody[] = [];
    // 3 × 110 events: under the per-socket ceiling (120 / 10 s), over the per-user one (300).
    for (const socket of sockets) {
      for (let index = 0; index < 110; index++) {
        results.push(await emitAck(socket, 'presence.unsubscribe', { userIds: [randomUUID()] }));
      }
    }
    expect(results.filter((r) => r.ok)).toHaveLength(300);
    expect(results.slice(300).every((r) => r.error?.code === 'TOO_MANY_REQUESTS')).toBe(true);
  });
});
