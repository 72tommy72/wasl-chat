import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { JobQueues } from '../../src/jobs/job-queues.service';
import { ScheduledMessagesService } from '../../src/messages/scheduled-messages.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { closeAllSockets, connectSocket, nextEvent } from '../utils/socket';
import { createTestApp } from '../utils/test-app';

interface ErrorBody {
  error: { code: string };
}
const codeOf = (res: request.Response): string => (res.body as ErrorBody).error.code;

interface Message {
  id: string;
  seq: number;
  content: string | null;
  mentions: string[];
  reactions: { emoji: string; count: number; userIds: string[] }[];
  pinned: boolean;
  threadRootId: string | null;
  threadReplyCount: number;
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

describe('Advanced message features (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  const createGroup = async (owner: TestUser, members: TestUser[]): Promise<string> =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'Squad', memberIds: members.map(({ id }) => id) })
          .expect(201)
      ).body as { id: string }
    ).id;

  const openDirect = async (from: TestUser, to: TestUser): Promise<string> =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(from))
          .send({ type: 'DIRECT', userId: to.id })
      ).body as { id: string }
    ).id;

  const send = (user: TestUser, conversationId: string, body: Record<string, unknown>) =>
    http()
      .post(`/api/v1/conversations/${conversationId}/messages`)
      .set(bearer(user))
      .send({ clientMessageId: randomUUID(), ...body });

  const sent = async (user: TestUser, conversationId: string, body: Record<string, unknown>) =>
    (await send(user, conversationId, body).expect(201)).body as Message;

  const getMessage = async (user: TestUser, conversationId: string, messageId: string) =>
    (
      await http()
        .get(`/api/v1/conversations/${conversationId}/messages/${messageId}`)
        .set(bearer(user))
        .expect(200)
    ).body as Message;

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

  describe('mentions', () => {
    it('resolves @usernames of members only, and notifies them', async () => {
      const owner = await createUser(app);
      const bob = await createUser(app);
      const carol = await createUser(app);
      const outsider = await createUser(app);
      const group = await createGroup(owner, [bob, carol]);

      const message = await sent(owner, group, {
        content: `Hi @${bob.username.toUpperCase()}, @${outsider.username}, @nobody_here and mail@${carol.username}.com`,
      });
      expect(message.mentions).toEqual([bob.id]);
      await eventually(async () =>
        (await prisma.notification.count({ where: { userId: bob.id, type: 'MENTION' } })) > 0
          ? true
          : null,
      );

      // Editing re-resolves: Carol is added (and notified), Bob is dropped.
      const edited = (
        await http()
          .patch(`/api/v1/conversations/${group}/messages/${message.id}`)
          .set(bearer(owner))
          .send({ content: `Actually @${carol.username}` })
          .expect(200)
      ).body as Message;
      expect(edited.mentions).toEqual([carol.id]);
      await eventually(async () =>
        (await prisma.notification.count({ where: { userId: carol.id, type: 'MENTION' } })) > 0
          ? true
          : null,
      );
      expect(
        await prisma.notification.count({ where: { userId: outsider.id, type: 'MENTION' } }),
      ).toBe(0);
    });
  });

  describe('reactions', () => {
    it('adds and removes emoji reactions idempotently, live and summarised', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const group = await createGroup(alice, [bob]);
      const message = await sent(alice, group, { content: 'Ship it?' });
      const base = `/api/v1/conversations/${group}/messages/${message.id}/reactions`;
      const aliceSocket = await connectSocket(app, alice.accessToken);

      const live = nextEvent(aliceSocket, 'reaction.added');
      await http().post(base).set(bearer(bob)).send({ emoji: '👍🏽' }).expect(204);
      expect(await live).toEqual({
        conversationId: group,
        messageId: message.id,
        userId: bob.id,
        emoji: '👍🏽',
      });
      await http().post(base).set(bearer(bob)).send({ emoji: '👍🏽' }).expect(204);
      await http().post(base).set(bearer(alice)).send({ emoji: '👍🏽' }).expect(204);
      await http().post(base).set(bearer(alice)).send({ emoji: '🚀' }).expect(204);

      expect((await getMessage(bob, group, message.id)).reactions).toEqual([
        { emoji: '👍🏽', count: 2, userIds: [bob.id, alice.id] },
        { emoji: '🚀', count: 1, userIds: [alice.id] },
      ]);
      await eventually(async () =>
        (await prisma.notification.count({
          where: { userId: alice.id, type: 'MESSAGE_REACTION', actorId: bob.id },
        })) > 0
          ? true
          : null,
      );

      await http()
        .delete(`${base}/${encodeURIComponent('👍🏽')}`)
        .set(bearer(bob))
        .expect(204);
      await http()
        .delete(`${base}/${encodeURIComponent('👍🏽')}`)
        .set(bearer(bob))
        .expect(204);
      expect((await getMessage(bob, group, message.id)).reactions[0]).toEqual({
        emoji: '👍🏽',
        count: 1,
        userIds: [alice.id],
      });

      for (const emoji of ['a', '👍👍', '', 'x'.repeat(40)]) {
        await http().post(base).set(bearer(bob)).send({ emoji }).expect(422);
      }
      await http().delete(`${base}/abc`).set(bearer(bob)).expect(422);
      for (const emoji of ['😀', '😃', '😄', '😁', '😆']) {
        await http().post(base).set(bearer(bob)).send({ emoji }).expect(204);
      }
      const limit = await http().post(base).set(bearer(bob)).send({ emoji: '🤣' }).expect(422);
      expect(codeOf(limit)).toBe('REACTION_LIMIT_REACHED');
    });

    it('refuses reactions on deleted messages, from outsiders, and across a block', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, bob);
      const message = await sent(alice, dm, { content: 'x' });
      const base = `/api/v1/conversations/${dm}/messages/${message.id}/reactions`;

      await http().post(base).set(bearer(outsider)).send({ emoji: '👍' }).expect(404);
      await http().post(`/api/v1/users/${alice.id}/block`).set(bearer(bob)).expect(204);
      expect(
        codeOf(await http().post(base).set(bearer(alice)).send({ emoji: '👍' }).expect(403)),
      ).toBe('USER_BLOCKED');
      await http().delete(`/api/v1/users/${alice.id}/block`).set(bearer(bob)).expect(204);
      await http()
        .delete(`/api/v1/conversations/${dm}/messages/${message.id}`)
        .set(bearer(alice))
        .expect(204);
      await http().post(base).set(bearer(bob)).send({ emoji: '👍' }).expect(404);
    });
  });

  describe('pins', () => {
    it('lets group admins pin, up to a limit, and lists pins newest first', async () => {
      const owner = await createUser(app);
      const member = await createUser(app);
      const group = await createGroup(owner, [member]);
      const first = await sent(member, group, { content: 'first' });
      const second = await sent(member, group, { content: 'second' });
      const pin = (id: string, user: TestUser) =>
        http().post(`/api/v1/conversations/${group}/messages/${id}/pin`).set(bearer(user));

      expect(codeOf(await pin(first.id, member).expect(403))).toBe('INSUFFICIENT_GROUP_ROLE');
      await pin(first.id, owner).expect(204);
      await pin(first.id, owner).expect(204);
      await pin(second.id, owner).expect(204);

      const pins = (
        await http().get(`/api/v1/conversations/${group}/pins`).set(bearer(member)).expect(200)
      ).body as Message[];
      expect(pins.map((m) => m.id)).toEqual([second.id, first.id]);
      expect((await getMessage(member, group, first.id)).pinned).toBe(true);

      await http()
        .delete(`/api/v1/conversations/${group}/messages/${first.id}/pin`)
        .set(bearer(owner))
        .expect(204);
      expect((await getMessage(member, group, first.id)).pinned).toBe(false);

      // Fill up to the limit directly, then one more is refused.
      const extra = [];
      for (let index = 0; index < 49; index++)
        extra.push(await sent(member, group, { content: `m${String(index)}` }));
      await prisma.pinnedMessage.createMany({
        data: extra.map((m) => ({ messageId: m.id, conversationId: group, pinnedById: owner.id })),
      });
      const over = await pin(first.id, owner).expect(409);
      expect(codeOf(over)).toBe('PIN_LIMIT_REACHED');
    });

    it('lets either person pin in a direct conversation; deleting a message unpins it', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const message = await sent(alice, dm, { content: 'remember this' });
      await http()
        .post(`/api/v1/conversations/${dm}/messages/${message.id}/pin`)
        .set(bearer(bob))
        .expect(204);
      await http()
        .delete(`/api/v1/conversations/${dm}/messages/${message.id}`)
        .set(bearer(alice))
        .expect(204);
      const pins = (
        await http().get(`/api/v1/conversations/${dm}/pins`).set(bearer(bob)).expect(200)
      ).body as Message[];
      expect(pins).toEqual([]);
    });

    it('refuses pin changes in a blocked direct conversation', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const message = await sent(alice, dm, { content: 'pinned before the block' });
      const path = `/api/v1/conversations/${dm}/messages/${message.id}/pin`;
      await http().post(path).set(bearer(alice)).expect(204);
      await http().post(`/api/v1/users/${alice.id}/block`).set(bearer(bob)).expect(204);

      expect(codeOf(await http().delete(path).set(bearer(alice)).expect(403))).toBe('USER_BLOCKED');
      expect(codeOf(await http().post(path).set(bearer(bob)).expect(403))).toBe('USER_BLOCKED');
    });
  });

  describe('threads', () => {
    it('keeps replies out of the main timeline and lists them with their root', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const group = await createGroup(alice, [bob]);
      const root = await sent(alice, group, { content: 'Design review?' });
      const bobSocket = await connectSocket(app, bob.accessToken);
      const pushed = nextEvent<{ message: Message }>(bobSocket, 'message.created');

      const reply = await sent(alice, group, { content: 'Thread reply 1', threadRootId: root.id });
      expect((await pushed).message.threadRootId).toBe(root.id);
      await sent(bob, group, { content: 'Thread reply 2', threadRootId: root.id });

      const thread = (
        await http()
          .get(`/api/v1/conversations/${group}/messages/${root.id}/thread?limit=1`)
          .set(bearer(bob))
          .expect(200)
      ).body as { data: Message[]; page: { nextCursor: string } };
      expect(thread.data.map((m) => m.content)).toEqual(['Thread reply 1']);
      const rest = (
        await http()
          .get(
            `/api/v1/conversations/${group}/messages/${root.id}/thread?cursor=${thread.page.nextCursor}`,
          )
          .set(bearer(bob))
          .expect(200)
      ).body as { data: Message[] };
      expect(rest.data.map((m) => m.content)).toEqual(['Thread reply 2']);

      const main = (
        await http().get(`/api/v1/conversations/${group}/messages`).set(bearer(bob)).expect(200)
      ).body as { data: Message[] };
      expect(main.data.map((m) => m.id)).not.toContain(reply.id);
      expect(main.data.find((m) => m.id === root.id)?.threadReplyCount).toBe(2);
    });

    it('is one level deep and stays inside its conversation', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const group = await createGroup(alice, [bob]);
      const other = await createGroup(alice, []);
      const root = await sent(alice, group, { content: 'root' });
      const reply = await sent(alice, group, { content: 'reply', threadRootId: root.id });
      const foreign = await sent(alice, other, { content: 'elsewhere' });

      for (const threadRootId of [reply.id, foreign.id, randomUUID()]) {
        expect(codeOf(await send(alice, group, { content: 'x', threadRootId }).expect(422))).toBe(
          'INVALID_THREAD_ROOT',
        );
      }
      // The same key with a different thread is a different message.
      const clientMessageId = randomUUID();
      await send(alice, group, { clientMessageId, content: 'k', threadRootId: root.id }).expect(
        201,
      );
      expect(codeOf(await send(alice, group, { clientMessageId, content: 'k' }).expect(409))).toBe(
        'IDEMPOTENCY_KEY_REUSED',
      );
    });
  });

  describe('scheduled messages', () => {
    const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

    it('schedules, lists, edits and cancels pending messages', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const base = `/api/v1/conversations/${dm}/scheduled-messages`;

      const created = (
        await http()
          .post(base)
          .set(bearer(alice))
          .send({ content: '  Happy birthday!  ', scheduledFor: inSeconds(3600) })
          .expect(201)
      ).body as { id: string; status: string; content: string; scheduledFor: string };
      expect(created).toMatchObject({ status: 'PENDING', content: 'Happy birthday!' });
      const job = await app
        .get(JobQueues)
        .queue('scheduled')
        .getJob(`scheduled-${created.id}-${String(new Date(created.scheduledFor).getTime())}`);
      expect(job?.opts.delay).toBeGreaterThan(3_500_000);

      const listed = (await http().get('/api/v1/scheduled-messages').set(bearer(alice)).expect(200))
        .body as { id: string }[];
      expect(listed.map((s) => s.id)).toEqual([created.id]);
      expect(
        (await http().get('/api/v1/scheduled-messages').set(bearer(bob)).expect(200)).body,
      ).toEqual([]);

      const edited = (
        await http()
          .patch(`/api/v1/scheduled-messages/${created.id}`)
          .set(bearer(alice))
          .send({ content: 'Happy birthday, Bob!', scheduledFor: inSeconds(7200) })
          .expect(200)
      ).body as { content: string };
      expect(edited.content).toBe('Happy birthday, Bob!');
      await http()
        .patch(`/api/v1/scheduled-messages/${created.id}`)
        .set(bearer(bob))
        .send({ content: 'x' })
        .expect(404);

      await http()
        .delete(`/api/v1/scheduled-messages/${created.id}`)
        .set(bearer(alice))
        .expect(204);
      const again = await http()
        .delete(`/api/v1/scheduled-messages/${created.id}`)
        .set(bearer(alice))
        .expect(409);
      expect(codeOf(again)).toBe('SCHEDULED_MESSAGE_NOT_EDITABLE');

      for (const scheduledFor of [
        inSeconds(-60),
        inSeconds(2),
        inSeconds(400 * 86_400),
        'tomorrow',
      ]) {
        const res = await http().post(base).set(bearer(alice)).send({ content: 'x', scheduledFor });
        expect(res.status).toBe(422);
      }
      await http()
        .post(base)
        .set(bearer(await createUser(app)))
        .send({ content: 'x', scheduledFor: inSeconds(3600) })
        .expect(404);
    });

    it('sends once when due, even if dispatched twice', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const scheduled = app.get(ScheduledMessagesService);
      const { id } = (
        await http()
          .post(`/api/v1/conversations/${dm}/scheduled-messages`)
          .set(bearer(alice))
          .send({ content: 'Reminder: standup', scheduledFor: inSeconds(3600) })
          .expect(201)
      ).body as { id: string };

      await scheduled.dispatch(id); // not due yet: nothing happens
      expect((await prisma.scheduledMessage.findUniqueOrThrow({ where: { id } })).status).toBe(
        'PENDING',
      );

      await prisma.scheduledMessage.update({ where: { id }, data: { scheduledFor: new Date() } });
      await Promise.all([scheduled.dispatch(id), scheduled.dispatch(id)]);

      const row = await prisma.scheduledMessage.findUniqueOrThrow({ where: { id } });
      expect(row.status).toBe('SENT');
      const messages = await prisma.message.findMany({ where: { conversationId: dm } });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        id: row.sentMessageId,
        senderId: alice.id,
        content: 'Reminder: standup',
        clientMessageId: id,
      });
    });

    it('fails permanently when the sender may no longer post, and recovers stale claims', async () => {
      const owner = await createUser(app);
      const bob = await createUser(app);
      const group = await createGroup(owner, [bob]);
      const scheduled = app.get(ScheduledMessagesService);
      const schedule = async (user: TestUser) =>
        (
          (
            await http()
              .post(`/api/v1/conversations/${group}/scheduled-messages`)
              .set(bearer(user))
              .send({ content: 'later', scheduledFor: inSeconds(3600) })
              .expect(201)
          ).body as { id: string }
        ).id;
      const bobs = await schedule(bob);
      const owners = await schedule(owner);

      await http()
        .delete(`/api/v1/conversations/${group}/members/${bob.id}`)
        .set(bearer(owner))
        .expect(204);
      await prisma.scheduledMessage.update({
        where: { id: bobs },
        data: { scheduledFor: new Date() },
      });
      await scheduled.dispatch(bobs);
      expect(
        await prisma.scheduledMessage.findUniqueOrThrow({ where: { id: bobs } }),
      ).toMatchObject({
        status: 'FAILED',
        failureReason: 'CONVERSATION_NOT_FOUND',
      });

      // A dispatcher claimed this one and died three minutes ago.
      await prisma.$executeRaw`
        UPDATE scheduled_messages
        SET status = 'SENDING', scheduled_for = now() - interval '5 minutes',
            updated_at = now() - interval '3 minutes'
        WHERE id = ${owners}::uuid`;
      expect(await scheduled.dispatchDue()).toBeGreaterThanOrEqual(1);
      expect(
        (await prisma.scheduledMessage.findUniqueOrThrow({ where: { id: owners } })).status,
      ).toBe('SENT');
    });

    it('never sends for a suspended account and erases drafts on deactivation', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const scheduled = app.get(ScheduledMessagesService);
      const schedule = async (user: TestUser) =>
        (
          (
            await http()
              .post(`/api/v1/conversations/${dm}/scheduled-messages`)
              .set(bearer(user))
              .send({ content: 'later', scheduledFor: inSeconds(3600) })
              .expect(201)
          ).body as { id: string }
        ).id;
      const alices = await schedule(alice);
      const bobs = await schedule(bob);

      // Suspended after scheduling: the row is due, but nothing may go out.
      await prisma.user.update({ where: { id: alice.id }, data: { status: 'SUSPENDED' } });
      await prisma.scheduledMessage.update({
        where: { id: alices },
        data: { scheduledFor: new Date() },
      });
      await scheduled.dispatch(alices);
      expect(
        await prisma.scheduledMessage.findUniqueOrThrow({ where: { id: alices } }),
      ).toMatchObject({ status: 'FAILED', failureReason: 'SENDER_INACTIVE' });
      expect(await prisma.message.count({ where: { conversationId: dm } })).toBe(0);

      await http()
        .post('/api/v1/users/me/deactivate')
        .set(bearer(bob))
        .send({ password: bob.password })
        .expect(204);
      expect(await prisma.scheduledMessage.count({ where: { id: bobs } })).toBe(0);
    });
  });
});
