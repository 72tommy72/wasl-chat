import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { DomainEvents } from '../../src/common/events/domain-events';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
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

interface ReadState {
  conversationId: string;
  lastReadSeq: number;
  lastDeliveredSeq: number;
  unreadCount: number;
}

describe('Receipts (e2e)', () => {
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

  const send = async (user: TestUser, conversationId: string, content = 'hi') =>
    (
      await http()
        .post(`/api/v1/conversations/${conversationId}/messages`)
        .set(bearer(user))
        .send({ clientMessageId: randomUUID(), content })
        .expect(201)
    ).body as { id: string; seq: number };

  const mark = (user: TestUser, conversationId: string, kind: 'read' | 'delivered', seq: unknown) =>
    http().post(`/api/v1/conversations/${conversationId}/${kind}`).set(bearer(user)).send({ seq });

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

  it('moves read and delivered positions forwards only, capped at the latest message', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const dm = await openDirect(alice, bob);
    for (let index = 0; index < 3; index++) await send(alice, dm);

    const delivered = (await mark(bob, dm, 'delivered', 1).expect(200)).body as ReadState;
    expect(delivered).toEqual({
      conversationId: dm,
      lastReadSeq: 0,
      lastDeliveredSeq: 1,
      unreadCount: 3,
    });

    const read = (await mark(bob, dm, 'read', 2).expect(200)).body as ReadState;
    expect(read).toMatchObject({ lastReadSeq: 2, lastDeliveredSeq: 2, unreadCount: 1 });

    // The future cannot be read; the past cannot be un-read.
    expect(((await mark(bob, dm, 'read', 999).expect(200)).body as ReadState).lastReadSeq).toBe(3);
    const backwards = (await mark(bob, dm, 'read', 1).expect(200)).body as ReadState;
    expect(backwards).toMatchObject({ lastReadSeq: 3, unreadCount: 0 });
    const lateDelivery = (await mark(bob, dm, 'delivered', 1).expect(200)).body as ReadState;
    expect(lateDelivery.lastDeliveredSeq).toBe(3);

    const conversation = (
      await http().get(`/api/v1/conversations/${dm}`).set(bearer(bob)).expect(200)
    ).body as { unreadCount: number; lastReadSeq: number };
    expect(conversation).toMatchObject({ unreadCount: 0, lastReadSeq: 3 });
  });

  it('ends at the highest position under concurrent, out-of-order receipts', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const dm = await openDirect(alice, bob);
    for (let index = 0; index < 10; index++) await send(alice, dm);
    const reads: unknown[] = [];
    const off = app.get(DomainEvents).on('message.read', (payload) => {
      reads.push(payload);
    });

    const order = [7, 3, 10, 1, 9, 2, 8, 4, 6, 5];
    await Promise.all(order.map((seq) => mark(bob, dm, 'read', seq).expect(200)));
    await mark(bob, dm, 'read', 10).expect(200); // duplicate: no event
    await sleep(50);
    off();

    const member = await prisma.conversationMember.findUniqueOrThrow({
      where: { conversationId_userId: { conversationId: dm, userId: bob.id } },
    });
    expect(member.lastReadSeq).toBe(10);
    expect(member.lastDeliveredSeq).toBe(10);
    // Only advancing receipts publish events: each one is a distinct position, the duplicate
    // and the receipts that arrived after a higher one published nothing.
    const seqs = reads.map((event) => (event as { seq: number }).seq);
    expect(seqs.length).toBeLessThanOrEqual(order.length);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(Math.max(...seqs)).toBe(10);
  });

  it('validates input and hides conversations from non-members', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const outsider = await createUser(app);
    const dm = await openDirect(alice, bob);

    for (const seq of [-1, 1.5, '3', null, undefined, 2_147_483_648]) {
      expect((await mark(bob, dm, 'read', seq)).status).toBe(422);
    }
    const res = await mark(outsider, dm, 'read', 1).expect(404);
    expect((res.body as { error: { code: string } }).error.code).toBe('CONVERSATION_NOT_FOUND');
  });

  it('pushes receipts to the other members and the read position to my other devices', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const dm = await openDirect(alice, bob);
    await send(alice, dm);
    await send(alice, dm);
    const bobTablet = await login(app, bob.email, bob.password, 'Tablet');

    const aliceSocket = await connectSocket(app, alice.accessToken);
    const bobPhone = await connectSocket(app, bob.accessToken);
    const bobOther = await connectSocket(app, bobTablet.tokens.accessToken);
    const phoneEcho = collect(bobPhone, 'conversation.read-state');

    const delivered = nextEvent(aliceSocket, 'receipt.delivered');
    expect(
      await emitAck(bobPhone, 'conversation.mark-delivered', { conversationId: dm, seq: 2 }),
    ).toMatchObject({ ok: true, data: { lastDeliveredSeq: 2 } });
    expect(await delivered).toEqual({ conversationId: dm, userId: bob.id, seq: 2 });

    const receipt = nextEvent<{ seq: number; readAt: string }>(aliceSocket, 'receipt.read');
    const sync = nextEvent(bobOther, 'conversation.read-state');
    const ack = await emitAck<ReadState>(bobPhone, 'conversation.mark-read', {
      conversationId: dm,
      seq: 2,
    });
    expect(ack).toMatchObject({ ok: true, data: { lastReadSeq: 2, unreadCount: 0 } });
    expect(await receipt).toMatchObject({ conversationId: dm, userId: bob.id, seq: 2 });
    expect(await sync).toEqual({ conversationId: dm, lastReadSeq: 2 });
    await sleep(100);
    // The device that sent the receipt already knows.
    expect(phoneEcho).toEqual([]);

    const invalid = await emitAck(bobPhone, 'conversation.mark-read', { conversationId: dm });
    expect(invalid).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
  });

  it('lists who has read, received or not yet received a group message', async () => {
    const owner = await createUser(app);
    const reader = await createUser(app);
    const receiver = await createUser(app);
    const offline = await createUser(app);
    const group = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'G', memberIds: [reader.id, receiver.id, offline.id] })
          .expect(201)
      ).body as { id: string }
    ).id;
    const message = await send(owner, group);
    await mark(reader, group, 'read', message.seq).expect(200);
    await mark(receiver, group, 'delivered', message.seq).expect(200);

    const receipts = (
      await http()
        .get(`/api/v1/conversations/${group}/messages/${message.id}/receipts`)
        .set(bearer(owner))
        .expect(200)
    ).body as Record<'read' | 'delivered' | 'pending', { userId: string }[]>;
    expect(receipts.read.map((r) => r.userId)).toEqual([reader.id]);
    expect(receipts.delivered.map((r) => r.userId)).toEqual([receiver.id]);
    expect(receipts.pending.map((r) => r.userId)).toEqual([offline.id]);

    await http()
      .get(`/api/v1/conversations/${group}/messages/${randomUUID()}/receipts`)
      .set(bearer(owner))
      .expect(404);
  });

  it('never shares read times between users with a block, in a shared group', async () => {
    const owner = await createUser(app);
    const blocker = await createUser(app);
    const other = await createUser(app);
    const group = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'G', memberIds: [blocker.id, other.id] })
          .expect(201)
      ).body as { id: string }
    ).id;
    await http().post(`/api/v1/users/${owner.id}/block`).set(bearer(blocker)).expect(204);
    const ownerSocket = await connectSocket(app, owner.accessToken);
    const ownerSees = collect<{ userId: string }>(ownerSocket, 'receipt.read');

    const message = await send(owner, group);
    await mark(blocker, group, 'read', message.seq).expect(200);
    await mark(other, group, 'read', message.seq).expect(200);
    await sleep(150);
    expect(ownerSees.map((r) => r.userId)).toEqual([other.id]);

    const receipts = (
      await http()
        .get(`/api/v1/conversations/${group}/messages/${message.id}/receipts`)
        .set(bearer(owner))
        .expect(200)
    ).body as Record<'read' | 'delivered' | 'pending', { userId: string }[]>;
    expect(receipts.read.map((r) => r.userId)).toEqual([other.id]);
    expect([...receipts.delivered, ...receipts.pending]).toEqual([]);
  });
});
