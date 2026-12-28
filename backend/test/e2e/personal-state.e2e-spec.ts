import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { bearer, createUser, login, type TestUser } from '../utils/auth';
import { sessionIdOf } from '../utils/eventually';
import {
  closeAllSockets,
  collect,
  connectSocket,
  emitAck,
  nextEvent,
  sleep,
} from '../utils/socket';
import { createTestApp } from '../utils/test-app';

interface Message {
  id: string;
  seq: number;
  content: string | null;
}
interface Page<T> {
  data: T[];
}
interface Conversation {
  id: string;
  unreadCount: number;
  clearedSeq: number;
  draft: string | null;
  draftUpdatedAt: string | null;
  lastMessage: { id: string } | null;
  members?: { user: { id: string }; lastReadSeq: number | null }[];
}

/**
 * State that belongs to one user across their devices: delete for me, clear chat, drafts, the
 * read receipts setting, which devices are online, and presence ending with the last shared
 * conversation.
 */
describe('Personal message state (e2e)', () => {
  let app: NestExpressApplication;
  const http = () => request(app.getHttpServer());

  const direct = async (a: TestUser, b: TestUser) =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(a))
          .send({ type: 'DIRECT', userId: b.id })
          .expect(201)
      ).body as { id: string }
    ).id;

  const send = async (user: TestUser, conversationId: string, content: string) =>
    (
      await http()
        .post(`/api/v1/conversations/${conversationId}/messages`)
        .set(bearer(user))
        .send({ clientMessageId: randomUUID(), content })
        .expect(201)
    ).body as Message;

  const history = async (user: { accessToken: string }, conversationId: string) =>
    (
      (
        await http()
          .get(`/api/v1/conversations/${conversationId}/messages`)
          .set(bearer(user))
          .expect(200)
      ).body as Page<Message>
    ).data.map(({ content }) => content);

  const conversation = async (user: { accessToken: string }, id: string) =>
    (await http().get(`/api/v1/conversations/${id}`).set(bearer(user)).expect(200))
      .body as Conversation;

  const secondDevice = async (user: TestUser) => ({
    accessToken: (await login(app, user.email, user.password, 'Tablet')).tokens.accessToken,
  });

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterEach(() => {
    closeAllSockets();
  });

  afterAll(async () => {
    await app.close();
  });

  it('deletes a message for me only, on all my devices, and keeps it deleted', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const dm = await direct(alice, bob);
    await send(alice, dm, 'one');
    const secret = await send(alice, dm, 'two private words');
    const tablet = await secondDevice(bob);
    const tabletSocket = await connectSocket(app, tablet.accessToken);
    const hiddenEvent = nextEvent<{ conversationId: string; messageId: string }>(
      tabletSocket,
      'message.hidden',
    );

    const hide = () =>
      http().post(`/api/v1/conversations/${dm}/messages/${secret.id}/hide`).set(bearer(bob));
    await hide().expect(204);
    await hide().expect(204); // idempotent
    expect(await hiddenEvent).toEqual({ conversationId: dm, messageId: secret.id });

    expect(await history(bob, dm)).toEqual(['one']);
    expect(await history(alice, dm)).toEqual(['two private words', 'one']);
    await http()
      .get(`/api/v1/conversations/${dm}/messages/${secret.id}`)
      .set(bearer(bob))
      .expect(404);
    expect((await conversation(bob, dm)).lastMessage?.id).not.toBe(secret.id);
    const found = (
      await http().get('/api/v1/search/messages?q=private').set(bearer(bob)).expect(200)
    ).body as Page<Message>;
    expect(found.data).toEqual([]);

    // An edit does not bring it back on Bob's devices.
    const bobSocket = await connectSocket(app, bob.accessToken);
    const updates = collect<{ message: Message }>(bobSocket, 'message.updated');
    await http()
      .patch(`/api/v1/conversations/${dm}/messages/${secret.id}`)
      .set(bearer(alice))
      .send({ content: 'two (edited)' })
      .expect(200);
    await sleep(200);
    expect(updates).toEqual([]);

    // Unknown messages and strangers get 404.
    await http()
      .post(`/api/v1/conversations/${dm}/messages/${randomUUID()}/hide`)
      .set(bearer(bob))
      .expect(404);
    const stranger = await createUser(app);
    await http()
      .post(`/api/v1/conversations/${dm}/messages/${secret.id}/hide`)
      .set(bearer(stranger))
      .expect(404);
  });

  it('clears the history for me only; new messages still arrive and count as unread', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const dm = await direct(alice, bob);
    const old = await send(alice, dm, 'before');
    const tabletSocket = await connectSocket(app, (await secondDevice(bob)).accessToken);
    const clearedEvent = nextEvent(tabletSocket, 'conversation.cleared');

    const cleared = (
      await http().post(`/api/v1/conversations/${dm}/clear`).set(bearer(bob)).expect(200)
    ).body as { clearedSeq: number };
    expect(cleared).toEqual({ conversationId: dm, clearedSeq: old.seq });
    expect(await clearedEvent).toEqual({ conversationId: dm, clearedSeq: old.seq });
    expect(await history(bob, dm)).toEqual([]);
    expect(await history(alice, dm)).toEqual(['before']);
    expect(await conversation(bob, dm)).toMatchObject({
      clearedSeq: old.seq,
      unreadCount: 0,
      lastMessage: null,
    });

    await send(alice, dm, 'after');
    expect(await history(bob, dm)).toEqual(['after']);
    expect((await conversation(bob, dm)).unreadCount).toBe(1);

    // Offline sync: the clear is reported, and edits to cleared messages are not sent.
    const state = (await http().get('/api/v1/sync/state').set(bearer(bob)).expect(200)).body as {
      changesToken: string;
      conversations: { conversationId: string; clearedSeq: number }[];
    };
    expect(state.conversations.find((c) => c.conversationId === dm)?.clearedSeq).toBe(old.seq);
    await http()
      .patch(`/api/v1/conversations/${dm}/messages/${old.id}`)
      .set(bearer(alice))
      .send({ content: 'before (edited)' })
      .expect(200);
    const changes = (
      await http()
        .get(`/api/v1/sync/changes?since=${encodeURIComponent(state.changesToken)}`)
        .set(bearer(bob))
        .expect(200)
    ).body as { messages: Message[]; cleared: { conversationId: string; clearedSeq: number }[] };
    expect(changes.messages.map(({ id }) => id)).not.toContain(old.id);
    expect(changes.cleared).toContainEqual({ conversationId: dm, clearedSeq: old.seq });
  });

  it('reports hides in offline sync', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const dm = await direct(alice, bob);
    const state = (await http().get('/api/v1/sync/state').set(bearer(bob)).expect(200)).body as {
      changesToken: string;
    };
    const message = await send(alice, dm, 'hide me');
    await http()
      .post(`/api/v1/conversations/${dm}/messages/${message.id}/hide`)
      .set(bearer(bob))
      .expect(204);
    const changes = (
      await http()
        .get(`/api/v1/sync/changes?since=${encodeURIComponent(state.changesToken)}`)
        .set(bearer(bob))
        .expect(200)
    ).body as { messages: Message[]; hidden: { conversationId: string; messageId: string }[] };
    expect(changes.hidden).toEqual([{ conversationId: dm, messageId: message.id }]);
    expect(changes.messages.map(({ id }) => id)).not.toContain(message.id);
  });

  it('syncs drafts across my devices', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const dm = await direct(alice, bob);
    const tabletSocket = await connectSocket(app, (await secondDevice(alice)).accessToken);
    const draftEvent = nextEvent<{ draft: string | null }>(tabletSocket, 'conversation.draft');
    const putDraft = (content: unknown) =>
      http().put(`/api/v1/conversations/${dm}/draft`).set(bearer(alice)).send({ content });

    await putDraft('half a thought').expect(204);
    expect(await draftEvent).toMatchObject({ conversationId: dm, draft: 'half a thought' });
    expect(await conversation(alice, dm)).toMatchObject({ draft: 'half a thought' });
    expect((await conversation(bob, dm)).draft).toBeNull(); // drafts are private
    const list = (await http().get('/api/v1/conversations').set(bearer(alice)).expect(200))
      .body as Page<Conversation>;
    expect(list.data.find(({ id }) => id === dm)?.draft).toBe('half a thought');

    await putDraft('   ').expect(204);
    const cleared = await conversation(alice, dm);
    expect(cleared.draft).toBeNull();
    expect(cleared.draftUpdatedAt).not.toBeNull();
    await putDraft('x'.repeat(4001)).expect(422);
    await putDraft(42).expect(422);
    await http()
      .put(`/api/v1/conversations/${dm}/draft`)
      .set(bearer(await createUser(app)))
      .send({ content: 'intruder' })
      .expect(404);
  });

  it('hides read receipts both ways in direct conversations when either person turns them off', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const dm = await direct(alice, bob);
    const fromAlice = await send(alice, dm, 'did you read this?');
    const me = (
      await http()
        .patch('/api/v1/users/me')
        .set(bearer(bob))
        .send({ readReceipts: false })
        .expect(200)
    ).body as { readReceipts: boolean };
    expect(me.readReceipts).toBe(false);

    const aliceSocket = await connectSocket(app, alice.accessToken);
    const aliceReceipts = collect(aliceSocket, 'receipt.read');
    await http()
      .post(`/api/v1/conversations/${dm}/read`)
      .set(bearer(bob))
      .send({ seq: fromAlice.seq })
      .expect(200);
    await sleep(200);
    expect(aliceReceipts).toEqual([]);

    const receipts = (
      await http()
        .get(`/api/v1/conversations/${dm}/messages/${fromAlice.id}/receipts`)
        .set(bearer(alice))
        .expect(200)
    ).body as { read: unknown[]; delivered: { userId: string; lastReadAt: unknown }[] };
    expect(receipts.read).toEqual([]);
    expect(receipts.delivered).toEqual([{ userId: bob.id, lastReadAt: null }]);
    const seenByAlice = await conversation(alice, dm);
    expect(seenByAlice.members?.find(({ user }) => user.id === bob.id)?.lastReadSeq).toBeNull();

    // Reciprocal: Bob no longer sees Alice's reads either.
    const fromBob = await send(bob, dm, 'and you?');
    const bobSocket = await connectSocket(app, bob.accessToken);
    const bobReceipts = collect(bobSocket, 'receipt.read');
    await http()
      .post(`/api/v1/conversations/${dm}/read`)
      .set(bearer(alice))
      .send({ seq: fromBob.seq })
      .expect(200);
    await sleep(200);
    expect(bobReceipts).toEqual([]);

    // Groups always share read receipts.
    const group = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(alice))
          .send({ type: 'GROUP', title: 'Team', memberIds: [bob.id] })
          .expect(201)
      ).body as { id: string }
    ).id;
    const inGroup = await send(alice, group, 'group news');
    const groupReceipt = nextEvent<{ userId: string }>(aliceSocket, 'receipt.read');
    await http()
      .post(`/api/v1/conversations/${group}/read`)
      .set(bearer(bob))
      .send({ seq: inGroup.seq })
      .expect(200);
    expect((await groupReceipt).userId).toBe(bob.id);
  });

  it('shows which of my devices are online and which receive pushes', async () => {
    const user = await createUser(app);
    const tablet = await secondDevice(user);
    await connectSocket(app, tablet.accessToken);
    await http()
      .put('/api/v1/auth/sessions/current/push-token')
      .set(bearer(user))
      .send({ token: `phone-${user.id}`, platform: 'ANDROID' })
      .expect(204);

    const sessions = (
      (await http().get('/api/v1/auth/sessions').set(bearer(user)).expect(200)).body as {
        data: { id: string; online: boolean | null; pushEnabled: boolean; current: boolean }[];
      }
    ).data;
    const byId = new Map(sessions.map((session) => [session.id, session]));
    expect(byId.get(sessionIdOf(user))).toMatchObject({
      current: true,
      online: false,
      pushEnabled: true,
    });
    expect(byId.get(sessionIdOf(tablet))).toMatchObject({ online: true, pushEnabled: false });
  });

  it('ends presence subscriptions when the last shared conversation is left', async () => {
    const [alice, bob, owner] = await Promise.all([
      createUser(app),
      createUser(app),
      createUser(app),
    ]);
    const group = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'Only link', memberIds: [alice.id, bob.id] })
          .expect(201)
      ).body as { id: string }
    ).id;
    const bobSocket = await connectSocket(app, bob.accessToken);
    const subscribed = await emitAck<{ statuses: { userId: string }[] }>(
      bobSocket,
      'presence.subscribe',
      { userIds: [alice.id] },
    );
    expect(subscribed.data?.statuses.map(({ userId }) => userId)).toEqual([alice.id]);

    // While they share the group, Bob sees Alice come online.
    const online = nextEvent<{ userId: string }>(bobSocket, 'presence.updated');
    const first = await connectSocket(app, alice.accessToken);
    expect((await online).userId).toBe(alice.id);
    first.disconnect();
    await sleep(200);

    await http().post(`/api/v1/conversations/${group}/leave`).set(bearer(alice)).expect(204);
    await sleep(200);
    const updates = collect(bobSocket, 'presence.updated');
    await connectSocket(app, alice.accessToken);
    await sleep(300);
    expect(updates).toEqual([]);
  });
});
