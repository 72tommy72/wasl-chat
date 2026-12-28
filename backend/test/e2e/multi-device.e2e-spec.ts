import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { MAX_ACTIVE_SESSIONS } from '../../src/auth/session.service';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { bearer, createUser, login, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { closeAllSockets, collect, connectSocket, nextEvent, sleep } from '../utils/socket';
import { createTestApp } from '../utils/test-app';

describe('Multi-device (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  /** A second device of the same user: its own session and tokens. */
  const secondDevice = async (user: TestUser, name = 'Tablet') => {
    const body = await login(app, user.email, user.password, name);
    return {
      ...user,
      accessToken: body.tokens.accessToken,
      refreshToken: body.tokens.refreshToken,
    };
  };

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

  it(`keeps at most ${String(MAX_ACTIVE_SESSIONS)} signed-in devices, signing out the least recently used`, async () => {
    const user = await createUser(app); // device 1
    await prisma.session.updateMany({
      where: { userId: user.id },
      data: { lastUsedAt: new Date(Date.now() - 86_400_000) },
    });
    const devices = [];
    for (let index = 0; index < MAX_ACTIVE_SESSIONS; index++) {
      devices.push(await secondDevice(user, `Device ${String(index + 2)}`));
    }

    const active = await prisma.session.count({ where: { userId: user.id, revokedAt: null } });
    expect(active).toBe(MAX_ACTIVE_SESSIONS);
    const oldest = await http().get('/api/v1/users/me').set(bearer(user)).expect(401);
    expect((oldest.body as { error: { code: string } }).error.code).toBe('SESSION_REVOKED');
    expect(
      await prisma.session.count({ where: { userId: user.id, revokedReason: 'SESSION_LIMIT' } }),
    ).toBe(1);
    await http()
      .get('/api/v1/users/me')
      .set(bearer(devices[0] ?? user))
      .expect(200);
  });

  it('tells my other devices when the list of signed-in devices changes', async () => {
    const phone = await createUser(app);
    const phoneSocket = await connectSocket(app, phone.accessToken);

    const signedIn = nextEvent<{ reason: string }>(phoneSocket, 'sessions.changed');
    const tablet = await secondDevice(phone);
    expect(await signedIn).toEqual({ reason: 'SIGNED_IN' });

    const tabletSocket = await connectSocket(app, tablet.accessToken);
    const tabletSession = await prisma.session.findFirstOrThrow({
      where: { userId: phone.id, deviceName: 'Tablet' },
    });
    const changed = nextEvent<{ reason: string }>(phoneSocket, 'sessions.changed');
    const kicked = nextEvent<{ reason: string }>(tabletSocket, 'session.revoked');
    await http().delete(`/api/v1/auth/sessions/${tabletSession.id}`).set(bearer(phone)).expect(204);
    expect(await kicked).toEqual({ reason: 'REVOKED_BY_USER' });
    expect(await changed).toEqual({ reason: 'REVOKED_BY_USER' });
  });

  it('mirrors notification reads and mute changes to my other devices only', async () => {
    const owner = await createUser(app);
    const me = await createUser(app);
    const group = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'G', memberIds: [me.id] })
          .expect(201)
      ).body as { id: string }
    ).id;
    const notification = await (async () => {
      const deadline = Date.now() + 3_000;
      for (;;) {
        const row = await prisma.notification.findFirst({ where: { userId: me.id } });
        if (row !== null) return row;
        if (Date.now() > deadline) throw new Error('no notification');
        await sleep(25);
      }
    })();
    const tablet = await secondDevice(me);
    const phoneSocket = await connectSocket(app, me.accessToken);
    const tabletSocket = await connectSocket(app, tablet.accessToken);
    const phoneEcho = collect(phoneSocket, 'notifications.read');

    const mirrored = nextEvent(tabletSocket, 'notifications.read');
    await http().post(`/api/v1/notifications/${notification.id}/read`).set(bearer(me)).expect(204);
    expect(await mirrored).toEqual({ notificationIds: [notification.id] });

    const until = new Date(Date.now() + 3_600_000).toISOString();
    const muted = nextEvent(tabletSocket, 'conversation.mute-changed');
    await http()
      .put(`/api/v1/conversations/${group}/mute`)
      .set(bearer(me))
      .send({ until })
      .expect(204);
    expect(await muted).toEqual({ conversationId: group, mutedUntil: until });
    await sleep(100);
    expect(phoneEcho).toEqual([]);
  });

  it('records when a device was last active when it connects', async () => {
    const user = await createUser(app);
    const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    const longAgo = new Date(Date.now() - 3_600_000);
    await prisma.session.update({ where: { id: session.id }, data: { lastUsedAt: longAgo } });

    await connectSocket(app, user.accessToken);
    await sleep(100);
    const touched = await prisma.session.findUniqueOrThrow({ where: { id: session.id } });
    expect(touched.lastUsedAt.getTime()).toBeGreaterThan(longAgo.getTime() + 3_000_000);
  });

  it('delivers my own sends to my other devices with the idempotency key', async () => {
    const me = await createUser(app);
    const friend = await createUser(app);
    const dm = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(me))
          .send({ type: 'DIRECT', userId: friend.id })
      ).body as { id: string }
    ).id;
    const tablet = await secondDevice(me);
    const tabletSocket = await connectSocket(app, tablet.accessToken);
    const clientMessageId = randomUUID();

    const mirrored = nextEvent<{ message: { clientMessageId: string } }>(
      tabletSocket,
      'message.created',
    );
    await http()
      .post(`/api/v1/conversations/${dm}/messages`)
      .set(bearer(me))
      .send({ clientMessageId, content: 'from my phone' })
      .expect(201);
    expect((await mirrored).message.clientMessageId).toBe(clientMessageId);
  });
});
