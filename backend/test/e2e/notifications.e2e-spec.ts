import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushNotifier, type PushNotification } from '../../src/push/push.notifier';
import { bearer, createUser, outbox, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { closeAllSockets, connectSocket, nextEvent, sleep } from '../utils/socket';
import { createTestApp } from '../utils/test-app';

interface Notification {
  id: string;
  type: string;
  actorId: string | null;
  conversationId: string | null;
  messageId: string | null;
  data: Record<string, unknown>;
  read: boolean;
}

interface NotificationPage {
  data: Notification[];
  page: { nextCursor: string | null; hasMore: boolean };
}

async function eventually<T>(probe: () => Promise<T | null>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('Condition not met in time');
    await new Promise((done) => setTimeout(done, 25));
  }
}

describe('Notifications (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  /** What the notification rules decided to push (delivery itself: push.e2e). */
  const pushes: PushNotification[] = [];
  let notifications: NotificationsService;
  const http = () => request(app.getHttpServer());

  const list = async (user: TestUser, query = '') =>
    (await http().get(`/api/v1/notifications${query}`).set(bearer(user)).expect(200))
      .body as NotificationPage;

  const createGroup = async (owner: TestUser, members: TestUser[]): Promise<string> =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'Launch', memberIds: members.map(({ id }) => id) })
          .expect(201)
      ).body as { id: string }
    ).id;

  const send = async (user: TestUser, conversationId: string, content = 'hello') =>
    (
      await http()
        .post(`/api/v1/conversations/${conversationId}/messages`)
        .set(bearer(user))
        .send({ clientMessageId: randomUUID(), content })
        .expect(201)
    ).body as { id: string };

  const pushesFor = (userId: string) => pushes.filter((push) => push.userId === userId);

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    const notifier = app.get(PushNotifier);
    const send = notifier.send.bind(notifier);
    jest.spyOn(notifier, 'send').mockImplementation((batch) => {
      pushes.push(...batch);
      return send(batch);
    });
    notifications = app.get(NotificationsService);
    await resetDatabase(prisma);
  });

  afterEach(() => {
    closeAllSockets();
  });

  afterAll(async () => {
    await app.close();
  });

  it('tells users they were added to a group: in-app, live, and by push when offline', async () => {
    const owner = await createUser(app);
    const online = await createUser(app);
    const offline = await createUser(app);
    const socket = await connectSocket(app, online.accessToken);
    const live = nextEvent<{ notification: Notification }>(socket, 'notification.created');

    const group = await createGroup(owner, [online, offline]);

    expect((await live).notification).toMatchObject({
      type: 'GROUP_INVITATION',
      actorId: owner.id,
      conversationId: group,
      data: { title: 'Launch' },
      read: false,
    });
    const offlineList = await eventually(async () => {
      const page = await list(offline);
      return page.data.length > 0 ? page : null;
    });
    expect(offlineList.data[0]?.type).toBe('GROUP_INVITATION');
    await eventually(() => Promise.resolve(pushesFor(offline.id).length > 0 ? true : null));
    expect(pushesFor(online.id)).toEqual([]);
    expect((await list(owner)).data).toEqual([]);
  });

  it('pushes new messages to offline members only, respecting mute and blocks', async () => {
    const owner = await createUser(app);
    const online = await createUser(app);
    const away = await createUser(app);
    const muted = await createUser(app);
    const blocker = await createUser(app);
    const group = await createGroup(owner, [online, away, muted, blocker]);
    await connectSocket(app, online.accessToken);
    await http()
      .put(`/api/v1/conversations/${group}/mute`)
      .set(bearer(muted))
      .send({ until: new Date(Date.now() + 3_600_000).toISOString() })
      .expect(204);
    await http().post(`/api/v1/users/${owner.id}/block`).set(bearer(blocker)).expect(204);

    const message = await send(owner, group);

    await eventually(() =>
      Promise.resolve(pushesFor(away.id).some((p) => p.messageId === message.id) ? true : null),
    );
    await sleep(150);
    expect(pushesFor(away.id).find((p) => p.messageId === message.id)).toEqual({
      userId: away.id,
      type: 'NEW_MESSAGE',
      conversationId: group,
      messageId: message.id,
    });
    for (const user of [online, muted, blocker, owner]) {
      expect(pushesFor(user.id).some((p) => p.messageId === message.id)).toBe(false);
    }
    // Ordinary messages do not create in-app rows: unread counters cover them.
    expect(await prisma.notification.count({ where: { messageId: message.id } })).toBe(0);
  });

  it('notifies mentions once, even through mute, and emails offline users at most hourly', async () => {
    const owner = await createUser(app);
    const mentioned = await createUser(app);
    const group = await createGroup(owner, [mentioned]);
    await http()
      .put(`/api/v1/conversations/${group}/mute`)
      .set(bearer(mentioned))
      .send({ until: new Date(Date.now() + 3_600_000).toISOString() })
      .expect(204);
    const first = await send(owner, group, 'ping');
    const second = await send(owner, group, 'ping again');
    outbox(app).clear();

    // What Phase 14's mention parsing feeds in; called twice to simulate a retried job.
    await notifications.onMessage({ messageId: first.id, mentionedUserIds: [mentioned.id] });
    await notifications.onMessage({ messageId: first.id, mentionedUserIds: [mentioned.id] });
    await notifications.onMessage({ messageId: second.id, mentionedUserIds: [mentioned.id] });

    const rows = await prisma.notification.findMany({
      where: { userId: mentioned.id, type: 'MENTION' },
    });
    expect(rows.map((row) => row.messageId).sort()).toEqual([first.id, second.id].sort());
    expect(pushesFor(mentioned.id).filter((p) => p.type === 'MENTION').length).toBeGreaterThan(0);

    const mail = await outbox(app).waitFor((m) => m.to === mentioned.email);
    expect(mail.template).toBe('mention');
    expect(mail.text).not.toContain('ping');
    await sleep(150);
    expect(outbox(app).sent.filter((m) => m.to === mentioned.email)).toHaveLength(1);
  });

  it('tells authors about reactions from others', async () => {
    const author = await createUser(app);
    const fan = await createUser(app);
    const group = await createGroup(author, [fan]);
    const message = await send(author, group);

    await notifications.onReaction({ messageId: message.id, userId: fan.id, emoji: '🎉' });
    await notifications.onReaction({ messageId: message.id, userId: fan.id, emoji: '🎉' });
    await notifications.onReaction({ messageId: message.id, userId: author.id, emoji: '👍' });

    const reactions = (await list(author)).data.filter((n) => n.type === 'MESSAGE_REACTION');
    expect(reactions).toEqual([
      expect.objectContaining({ actorId: fan.id, messageId: message.id, data: { emoji: '🎉' } }),
    ]);
  });

  it('lists, counts and marks notifications as read', async () => {
    const owner = await createUser(app);
    const user = await createUser(app);
    const other = await createUser(app);
    for (let index = 0; index < 3; index++) await createGroup(owner, [user]);
    await eventually(async () => ((await list(user)).data.length === 3 ? true : null));

    const first = await list(user, '?limit=2');
    expect(first.data).toHaveLength(2);
    expect(first.page.hasMore).toBe(true);
    const second = await list(user, `?limit=2&cursor=${first.page.nextCursor ?? ''}`);
    expect(second.data).toHaveLength(1);

    const count = async () =>
      (
        (await http().get('/api/v1/notifications/unread-count').set(bearer(user)).expect(200))
          .body as { count: number }
      ).count;
    expect(await count()).toBe(3);

    const target = first.data[0]?.id ?? '';
    await http().post(`/api/v1/notifications/${target}/read`).set(bearer(other)).expect(404);
    await http().post(`/api/v1/notifications/${target}/read`).set(bearer(user)).expect(204);
    await http().post(`/api/v1/notifications/${target}/read`).set(bearer(user)).expect(204);
    expect(await count()).toBe(2);
    expect((await list(user, '?unread=true')).data.map((n) => n.id)).not.toContain(target);

    await http().post('/api/v1/notifications/read-all').set(bearer(user)).expect(204);
    expect(await count()).toBe(0);
    await http().get('/api/v1/notifications?unread=maybe').set(bearer(user)).expect(422);
  });
});
