import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { DomainEvents } from '../../src/common/events/domain-events';
import type { DomainEventMap } from '../../src/common/events/domain-event-map';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { createTestApp } from '../utils/test-app';

interface ErrorBody {
  error: { code: string; details?: { field: string; rule: string }[] };
}
const codeOf = (res: request.Response): string => (res.body as ErrorBody).error.code;

interface Message {
  id: string;
  conversationId: string;
  seq: number;
  senderId: string;
  type: string;
  content: string | null;
  clientMessageId: string | null;
  replyTo: { id: string; content: string | null; unavailable: boolean } | null;
  forwarded: boolean;
  attachments: { id: string; kind: string; url: string }[];
  editedAt: string | null;
  deleted: boolean;
  expiresAt: string | null;
}

interface MessagePage {
  data: Message[];
  page: { nextCursor: string | null; hasMore: boolean };
}

describe('Messages (e2e)', () => {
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

  const createGroup = async (owner: TestUser, members: TestUser[]): Promise<string> =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'Team', memberIds: members.map(({ id }) => id) })
          .expect(201)
      ).body as { id: string }
    ).id;

  const send = (user: TestUser, conversationId: string, body: Record<string, unknown> = {}) =>
    http()
      .post(`/api/v1/conversations/${conversationId}/messages`)
      .set(bearer(user))
      .send({ clientMessageId: randomUUID(), content: 'hello', ...body });

  const sent = async (
    user: TestUser,
    conversationId: string,
    body: Record<string, unknown> = {},
  ): Promise<Message> => (await send(user, conversationId, body).expect(201)).body as Message;

  const history = async (user: TestUser, conversationId: string, query = '') =>
    (
      await http()
        .get(`/api/v1/conversations/${conversationId}/messages${query}`)
        .set(bearer(user))
        .expect(200)
    ).body as MessagePage;

  const insertAttachment = (
    conversationId: string,
    uploaderId: string,
    overrides: Partial<{ kind: 'IMAGE' | 'FILE' | 'AUDIO'; status: 'READY' | 'PROCESSING' }> = {},
  ) =>
    prisma.attachment.create({
      data: {
        conversationId,
        uploaderId,
        kind: overrides.kind ?? 'IMAGE',
        status: overrides.status ?? 'READY',
        mimeType: overrides.kind === 'FILE' ? 'application/pdf' : 'image/png',
        fileName: 'file.bin',
        sizeBytes: 10,
        sha256: '0'.repeat(64),
        storageKey: `test/${randomUUID()}`,
      },
    });

  const capture = <K extends keyof DomainEventMap>(event: K) => {
    const payloads: DomainEventMap[K][] = [];
    const off = app.get(DomainEvents).on(event, (payload) => {
      payloads.push(payload);
    });
    return {
      payloads,
      stop: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        off();
      },
    };
  };

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('sending', () => {
    it('persists, orders and returns the message; the recipient gets an unread', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const created = capture('message.created');

      const res = await send(alice, dm, { content: '  Hello Bob  ' }).expect(201);
      const message = res.body as Message;

      expect(message).toMatchObject({
        conversationId: dm,
        seq: 1,
        senderId: alice.id,
        type: 'TEXT',
        content: 'Hello Bob',
        deleted: false,
        forwarded: false,
        attachments: [],
      });
      expect(message.clientMessageId).not.toBeNull();
      await created.stop();
      expect(created.payloads).toEqual([
        expect.objectContaining({ conversationId: dm, messageId: message.id, seq: 1 }),
      ]);

      // Only the sender sees their idempotency key.
      const asBob = (
        await http()
          .get(`/api/v1/conversations/${dm}/messages/${message.id}`)
          .set(bearer(bob))
          .expect(200)
      ).body as Message;
      expect(asBob.clientMessageId).toBeNull();

      const bobsView = (
        await http().get(`/api/v1/conversations/${dm}`).set(bearer(bob)).expect(200)
      ).body as { unreadCount: number; lastMessage: { content: string } };
      expect(bobsView).toMatchObject({ unreadCount: 1, lastMessage: { content: 'Hello Bob' } });
      const alicesView = (
        await http().get(`/api/v1/conversations/${dm}`).set(bearer(alice)).expect(200)
      ).body as { unreadCount: number };
      expect(alicesView.unreadCount).toBe(0);
    });

    it('is idempotent per clientMessageId, also for concurrent retries', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const other = await openDirect(alice, await createUser(app));
      const clientMessageId = randomUUID();

      const first = await send(alice, dm, { clientMessageId, content: 'once' }).expect(201);
      const retry = await send(alice, dm, { clientMessageId, content: 'once' }).expect(200);
      expect((retry.body as Message).id).toBe((first.body as Message).id);

      const changed = await send(alice, dm, { clientMessageId, content: 'twice' }).expect(409);
      expect(codeOf(changed)).toBe('IDEMPOTENCY_KEY_REUSED');
      const elsewhere = await send(alice, other, { clientMessageId, content: 'once' }).expect(409);
      expect(codeOf(elsewhere)).toBe('IDEMPOTENCY_KEY_REUSED');

      // A different sender may use the same key: keys are scoped per sender.
      await send(bob, dm, { clientMessageId, content: 'once' }).expect(201);

      const raceKey = randomUUID();
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          send(alice, dm, { clientMessageId: raceKey, content: 'r' }),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
      expect(new Set(results.map((r) => (r.body as Message).id)).size).toBe(1);
      expect(await prisma.message.count({ where: { clientMessageId: raceKey } })).toBe(1);
    });

    it('gives concurrent sends a gap-free, unique sequence', async () => {
      const owner = await createUser(app);
      const bob = await createUser(app);
      const group = await createGroup(owner, [bob]);

      const results = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          send(index % 2 === 0 ? owner : bob, group, { content: `m${String(index)}` }),
        ),
      );

      expect(results.every((r) => r.status === 201)).toBe(true);
      const seqs = results.map((r) => (r.body as Message).seq).sort((a, b) => a - b);
      // Seq 1 is the "group created" entry.
      expect(seqs).toEqual(Array.from({ length: 20 }, (_, index) => index + 2));
    });

    it('validates input and never accepts server-owned fields', async () => {
      const alice = await createUser(app);
      const dm = await openDirect(alice, await createUser(app));

      expect(codeOf(await send(alice, dm, { content: undefined }).expect(422))).toBe(
        'EMPTY_MESSAGE',
      );
      expect(codeOf(await send(alice, dm, { content: '   \n ' }).expect(422))).toBe(
        'EMPTY_MESSAGE',
      );
      for (const body of [
        { content: 'x'.repeat(4001) },
        { clientMessageId: 'not-a-uuid' },
        { clientMessageId: undefined },
        { content: 42 },
        { senderId: randomUUID() },
        { seq: 1 },
        { type: 'SYSTEM' },
        { attachmentIds: Array.from({ length: 11 }, () => randomUUID()) },
      ]) {
        const res = await send(alice, dm, body);
        expect(res.status).toBe(422);
        expect(codeOf(res)).toBe('VALIDATION_FAILED');
      }
      const nul = await send(alice, dm, { content: 'a\u0000b' }).expect(422);
      expect((nul.body as ErrorBody).error.details?.[0]).toMatchObject({
        field: 'content',
        rule: 'noNulCharacters',
      });
      await send(alice, dm, { content: 'x'.repeat(4000) }).expect(201);
    });

    it('requires membership, and respects blocks and deleted accounts in direct conversations', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const carol = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, bob);
      const dmCarol = await openDirect(alice, carol);

      expect(codeOf(await send(outsider, dm).expect(404))).toBe('CONVERSATION_NOT_FOUND');
      expect(
        codeOf(
          await http()
            .get(`/api/v1/conversations/${dm}/messages`)
            .set(bearer(outsider))
            .expect(404),
        ),
      ).toBe('CONVERSATION_NOT_FOUND');

      await http().post(`/api/v1/users/${alice.id}/block`).set(bearer(bob)).expect(204);
      expect(codeOf(await send(alice, dm).expect(403))).toBe('USER_BLOCKED');
      expect(codeOf(await send(bob, dm).expect(403))).toBe('USER_BLOCKED');
      // History stays readable.
      await http().get(`/api/v1/conversations/${dm}/messages`).set(bearer(alice)).expect(200);

      await http()
        .post('/api/v1/users/me/deactivate')
        .set(bearer(carol))
        .send({ password: carol.password })
        .expect(204);
      expect(codeOf(await send(alice, dmCarol).expect(403))).toBe('RECIPIENT_UNAVAILABLE');
    });

    it('stops removed members from posting or reading', async () => {
      const owner = await createUser(app);
      const bob = await createUser(app);
      const group = await createGroup(owner, [bob]);
      await sent(bob, group);

      await http()
        .delete(`/api/v1/conversations/${group}/members/${bob.id}`)
        .set(bearer(owner))
        .expect(204);

      expect(codeOf(await send(bob, group).expect(404))).toBe('CONVERSATION_NOT_FOUND');
      await http().get(`/api/v1/conversations/${group}/messages`).set(bearer(bob)).expect(404);
    });

    it('replies only to visible messages of the same conversation', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const elsewhere = await openDirect(alice, await createUser(app));
      const original = await sent(bob, dm, { content: 'Question?' });
      const foreign = await sent(alice, elsewhere);

      const reply = await sent(alice, dm, { content: 'Answer', replyToId: original.id });
      expect(reply.replyTo).toEqual(
        expect.objectContaining({ id: original.id, content: 'Question?', unavailable: false }),
      );

      expect(codeOf(await send(alice, dm, { replyToId: foreign.id }).expect(422))).toBe(
        'INVALID_REPLY_TARGET',
      );
      await http()
        .delete(`/api/v1/conversations/${dm}/messages/${original.id}`)
        .set(bearer(bob))
        .expect(204);
      expect(codeOf(await send(alice, dm, { replyToId: original.id }).expect(422))).toBe(
        'INVALID_REPLY_TARGET',
      );
      // Existing replies now show the original as unavailable.
      const reloaded = (
        await http()
          .get(`/api/v1/conversations/${dm}/messages/${reply.id}`)
          .set(bearer(alice))
          .expect(200)
      ).body as Message;
      expect(reloaded.replyTo).toMatchObject({ content: null, unavailable: true });
    });

    it('links only your own unused, ready attachments of this conversation', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const elsewhere = await openDirect(alice, await createUser(app));
      const image = await insertAttachment(dm, alice.id);
      const second = await insertAttachment(dm, alice.id);

      const withImages = await sent(alice, dm, {
        content: undefined,
        attachmentIds: [image.id, second.id],
      });
      expect(withImages).toMatchObject({ type: 'IMAGE', content: null });
      expect(withImages.attachments.map((a) => a.id)).toEqual([image.id, second.id]);
      expect(withImages.attachments[0]?.url).toMatch(
        new RegExp(`^/api/v1/attachments/${image.id}/content\\?exp=\\d+&sig=`),
      );

      const file = await insertAttachment(dm, alice.id, { kind: 'FILE' });
      expect((await sent(alice, dm, { attachmentIds: [file.id] })).type).toBe('FILE');

      for (const attachment of [
        image, // already used
        await insertAttachment(dm, bob.id), // someone else's
        await insertAttachment(elsewhere, alice.id), // another conversation
        await insertAttachment(dm, alice.id, { status: 'PROCESSING' }),
      ]) {
        const res = await send(alice, dm, { attachmentIds: [attachment.id] });
        expect(res.status).toBe(422);
        expect(codeOf(res)).toBe('ATTACHMENT_NOT_USABLE');
      }
      expect(codeOf(await send(alice, dm, { attachmentIds: [randomUUID()] }).expect(422))).toBe(
        'ATTACHMENT_NOT_USABLE',
      );

      // Two sends racing for the same attachment: one wins.
      const contested = await insertAttachment(dm, alice.id);
      const race = await Promise.all([
        send(alice, dm, { attachmentIds: [contested.id] }),
        send(alice, dm, { attachmentIds: [contested.id] }),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([201, 422]);
    });

    it('sets the expiry of disappearing messages and hides them once expired', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      await http()
        .patch(`/api/v1/conversations/${dm}`)
        .set(bearer(alice))
        .send({ messageTtlSeconds: 60 })
        .expect(200);

      const before = Date.now();
      const message = await sent(alice, dm, { content: 'secret' });
      const expiresAt = new Date(message.expiresAt ?? 0).getTime();
      expect(expiresAt).toBeGreaterThanOrEqual(before + 59_000);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 61_000);

      await prisma.message.update({
        where: { id: message.id },
        data: { expiresAt: new Date(Date.now() - 1) },
      });
      expect((await history(bob, dm)).data.map((m) => m.id)).not.toContain(message.id);
      expect(
        codeOf(
          await http()
            .get(`/api/v1/conversations/${dm}/messages/${message.id}`)
            .set(bearer(bob))
            .expect(404),
        ),
      ).toBe('MESSAGE_NOT_FOUND');
    });
  });

  describe('history', () => {
    it('pages backwards from the newest message and catches up forwards with "after"', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      for (let index = 1; index <= 5; index++) {
        await sent(index % 2 === 0 ? bob : alice, dm, { content: `m${String(index)}` });
      }
      // A thread reply is not part of the main timeline.
      const root = await prisma.message.findFirstOrThrow({ where: { conversationId: dm, seq: 1 } });
      const threadReply = await sent(alice, dm, { content: 'in thread' });
      await prisma.message.update({
        where: { id: threadReply.id },
        data: { threadRootId: root.id },
      });

      const first = await history(alice, dm, '?limit=2');
      expect(first.data.map((m) => m.seq)).toEqual([5, 4]);
      expect(first.page.hasMore).toBe(true);
      const second = await history(alice, dm, `?limit=2&cursor=${first.page.nextCursor ?? ''}`);
      expect(second.data.map((m) => m.seq)).toEqual([3, 2]);
      const third = await history(alice, dm, `?limit=2&cursor=${second.page.nextCursor ?? ''}`);
      expect(third.data.map((m) => m.seq)).toEqual([1]);
      expect(third.page).toEqual({ nextCursor: null, hasMore: false });

      const catchUp = await history(bob, dm, '?after=2&limit=2');
      expect(catchUp.data.map((m) => m.seq)).toEqual([3, 4]);
      const rest = await history(bob, dm, `?limit=2&cursor=${catchUp.page.nextCursor ?? ''}`);
      expect(rest.data.map((m) => m.seq)).toEqual([5]);
      expect(rest.page.hasMore).toBe(false);

      for (const query of ['?cursor=garbage', '?after=-1', '?after=abc', '?after=99999999999']) {
        const res = await http()
          .get(`/api/v1/conversations/${dm}/messages${query}`)
          .set(bearer(alice));
        expect([400, 422]).toContain(res.status);
      }
      const both = await http()
        .get(`/api/v1/conversations/${dm}/messages?after=1&cursor=${first.page.nextCursor ?? ''}`)
        .set(bearer(alice))
        .expect(422);
      expect(codeOf(both)).toBe('VALIDATION_FAILED');
    });

    it('does not serve a message through another conversation (IDOR)', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const mallory = await createUser(app);
      const private_ = await openDirect(alice, bob);
      const secret = await sent(alice, private_, { content: 'private' });
      const malloryDm = await openDirect(mallory, alice);

      for (const res of [
        await http()
          .get(`/api/v1/conversations/${malloryDm}/messages/${secret.id}`)
          .set(bearer(mallory)),
        await http()
          .patch(`/api/v1/conversations/${malloryDm}/messages/${secret.id}`)
          .set(bearer(mallory))
          .send({ content: 'pwned' }),
        await http()
          .delete(`/api/v1/conversations/${malloryDm}/messages/${secret.id}`)
          .set(bearer(mallory)),
        await http()
          .post(`/api/v1/conversations/${malloryDm}/messages/${secret.id}/forward`)
          .set(bearer(mallory))
          .send({ conversationId: malloryDm, clientMessageId: randomUUID() }),
      ]) {
        expect(res.status).toBe(404);
        expect(codeOf(res)).toBe('MESSAGE_NOT_FOUND');
      }
      expect(codeOf(await send(mallory, malloryDm, { replyToId: secret.id }).expect(422))).toBe(
        'INVALID_REPLY_TARGET',
      );
      const intact = await prisma.message.findUniqueOrThrow({ where: { id: secret.id } });
      expect(intact).toMatchObject({ content: 'private', deletedAt: null });
    });
  });

  describe('editing', () => {
    it('lets the author edit within the window', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const message = await sent(alice, dm, { content: 'teh typo' });
      const updated = capture('message.updated');

      const edited = (
        await http()
          .patch(`/api/v1/conversations/${dm}/messages/${message.id}`)
          .set(bearer(alice))
          .send({ content: ' the typo ' })
          .expect(200)
      ).body as Message;
      expect(edited).toMatchObject({ content: 'the typo', seq: message.seq });
      expect(edited.editedAt).not.toBeNull();
      await updated.stop();
      expect(updated.payloads).toHaveLength(1);

      const notMine = await http()
        .patch(`/api/v1/conversations/${dm}/messages/${message.id}`)
        .set(bearer(bob))
        .send({ content: 'hijack' })
        .expect(403);
      expect(codeOf(notMine)).toBe('NOT_MESSAGE_AUTHOR');

      await prisma.message.update({
        where: { id: message.id },
        data: { createdAt: new Date(Date.now() - 16 * 60 * 1000) },
      });
      const late = await http()
        .patch(`/api/v1/conversations/${dm}/messages/${message.id}`)
        .set(bearer(alice))
        .send({ content: 'too late' })
        .expect(422);
      expect(codeOf(late)).toBe('EDIT_WINDOW_EXPIRED');

      await http()
        .patch(`/api/v1/conversations/${dm}/messages/${message.id}`)
        .set(bearer(alice))
        .send({ content: '  ' })
        .expect(422);
    });

    it('never edits SYSTEM, deleted or forwarded messages', async () => {
      const owner = await createUser(app);
      const group = await createGroup(owner, []);
      const systemMessage = await prisma.message.findFirstOrThrow({
        where: { conversationId: group, type: 'SYSTEM' },
      });
      const deleted = await sent(owner, group);
      await http()
        .delete(`/api/v1/conversations/${group}/messages/${deleted.id}`)
        .set(bearer(owner))
        .expect(204);
      const source = await sent(owner, group, { content: 'fwd me' });
      const forwarded = (
        await http()
          .post(`/api/v1/conversations/${group}/messages/${source.id}/forward`)
          .set(bearer(owner))
          .send({ conversationId: group, clientMessageId: randomUUID() })
          .expect(201)
      ).body as Message;

      for (const id of [systemMessage.id, deleted.id, forwarded.id]) {
        const res = await http()
          .patch(`/api/v1/conversations/${group}/messages/${id}`)
          .set(bearer(owner))
          .send({ content: 'changed' })
          .expect(422);
        expect(codeOf(res)).toBe('MESSAGE_NOT_EDITABLE');
      }
    });
  });

  describe('deleting', () => {
    it('leaves a tombstone and removes content, attachments, reactions and pins', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const attachment = await insertAttachment(dm, alice.id);
      const message = await sent(alice, dm, { content: 'oops', attachmentIds: [attachment.id] });
      await prisma.messageReaction.create({
        data: { messageId: message.id, userId: bob.id, emoji: '👍' },
      });
      await prisma.pinnedMessage.create({
        data: { messageId: message.id, conversationId: dm, pinnedById: bob.id },
      });
      const deleted = capture('message.deleted');
      const orphaned = capture('storage.orphaned');

      // The other participant of a direct conversation cannot delete it.
      expect(
        codeOf(
          await http()
            .delete(`/api/v1/conversations/${dm}/messages/${message.id}`)
            .set(bearer(bob))
            .expect(403),
        ),
      ).toBe('NOT_MESSAGE_AUTHOR');

      await http()
        .delete(`/api/v1/conversations/${dm}/messages/${message.id}`)
        .set(bearer(alice))
        .expect(204);
      await http()
        .delete(`/api/v1/conversations/${dm}/messages/${message.id}`)
        .set(bearer(alice))
        .expect(204);

      const tombstone = (await history(bob, dm)).data.find((m) => m.id === message.id);
      expect(tombstone).toMatchObject({
        seq: message.seq,
        deleted: true,
        content: null,
        attachments: [],
      });
      expect(await prisma.messageReaction.count({ where: { messageId: message.id } })).toBe(0);
      expect(await prisma.pinnedMessage.count({ where: { messageId: message.id } })).toBe(0);
      expect(await prisma.attachment.count({ where: { id: attachment.id } })).toBe(0);
      await deleted.stop();
      await orphaned.stop();
      expect(deleted.payloads).toHaveLength(1);
      expect(orphaned.payloads).toEqual([{ keys: [attachment.storageKey] }]);
    });

    it('lets group admins moderate, but not members; SYSTEM entries stay', async () => {
      const owner = await createUser(app);
      const admin = await createUser(app);
      const member = await createUser(app);
      const group = await createGroup(owner, [admin, member]);
      await http()
        .patch(`/api/v1/conversations/${group}/members/${admin.id}`)
        .set(bearer(owner))
        .send({ role: 'ADMIN' })
        .expect(200);
      const byOwner = await sent(owner, group);
      const byMember = await sent(member, group);

      expect(
        codeOf(
          await http()
            .delete(`/api/v1/conversations/${group}/messages/${byOwner.id}`)
            .set(bearer(member))
            .expect(403),
        ),
      ).toBe('NOT_MESSAGE_AUTHOR');
      await http()
        .delete(`/api/v1/conversations/${group}/messages/${byMember.id}`)
        .set(bearer(admin))
        .expect(204);

      // Moderation goes down the ranks only: an admin cannot delete the owner's or another
      // admin's messages; the owner can delete an admin's.
      const otherAdmin = await createUser(app);
      await http()
        .post(`/api/v1/conversations/${group}/members`)
        .set(bearer(owner))
        .send({ userIds: [otherAdmin.id] })
        .expect(200);
      await http()
        .patch(`/api/v1/conversations/${group}/members/${otherAdmin.id}`)
        .set(bearer(owner))
        .send({ role: 'ADMIN' })
        .expect(200);
      const byOtherAdmin = await sent(otherAdmin, group);
      for (const target of [byOwner, byOtherAdmin]) {
        expect(
          codeOf(
            await http()
              .delete(`/api/v1/conversations/${group}/messages/${target.id}`)
              .set(bearer(admin))
              .expect(403),
          ),
        ).toBe('NOT_MESSAGE_AUTHOR');
      }
      await http()
        .delete(`/api/v1/conversations/${group}/messages/${byOtherAdmin.id}`)
        .set(bearer(owner))
        .expect(204);
      // Someone who left no longer has a rank: admins can clean up their messages.
      const leaver = await sent(member, group);
      await http().post(`/api/v1/conversations/${group}/leave`).set(bearer(member)).expect(204);
      await http()
        .delete(`/api/v1/conversations/${group}/messages/${leaver.id}`)
        .set(bearer(admin))
        .expect(204);

      const systemMessage = await prisma.message.findFirstOrThrow({
        where: { conversationId: group, type: 'SYSTEM' },
      });
      expect(
        codeOf(
          await http()
            .delete(`/api/v1/conversations/${group}/messages/${systemMessage.id}`)
            .set(bearer(owner))
            .expect(422),
        ),
      ).toBe('MESSAGE_NOT_EDITABLE');
    });
  });

  describe('forwarding', () => {
    it('copies a message into another conversation of yours, idempotently', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const carol = await createUser(app);
      const fromDm = await openDirect(bob, alice);
      const toDm = await openDirect(alice, carol);
      const notMine = await openDirect(bob, carol);
      const source = await sent(bob, fromDm, { content: 'pass it on' });
      const clientMessageId = randomUUID();
      const forward = (conversationId: string, key = clientMessageId) =>
        http()
          .post(`/api/v1/conversations/${fromDm}/messages/${source.id}/forward`)
          .set(bearer(alice))
          .send({ conversationId, clientMessageId: key });

      const first = (await forward(toDm).expect(201)).body as Message;
      expect(first).toMatchObject({
        conversationId: toDm,
        senderId: alice.id,
        content: 'pass it on',
        forwarded: true,
      });
      expect(JSON.stringify(first)).not.toContain(source.id);
      expect(((await forward(toDm).expect(200)).body as Message).id).toBe(first.id);

      expect(codeOf(await forward(notMine, randomUUID()).expect(404))).toBe(
        'CONVERSATION_NOT_FOUND',
      );

      // Attachment copies are covered by attachments.e2e-spec. SYSTEM entries are not messages.
      const group = (
        (
          await http()
            .post('/api/v1/conversations')
            .set(bearer(alice))
            .send({ type: 'GROUP', title: 'G', memberIds: [] })
            .expect(201)
        ).body as { id: string }
      ).id;
      const created = await prisma.message.findFirstOrThrow({
        where: { conversationId: group, type: 'SYSTEM' },
      });
      const refused = await http()
        .post(`/api/v1/conversations/${group}/messages/${created.id}/forward`)
        .set(bearer(alice))
        .send({ conversationId: toDm, clientMessageId: randomUUID() })
        .expect(422);
      expect(codeOf(refused)).toBe('MESSAGE_NOT_FORWARDABLE');
    });
  });
});
