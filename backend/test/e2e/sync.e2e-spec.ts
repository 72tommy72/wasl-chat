import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { encodeCursor } from '../../src/common/pagination/cursor';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { createTestApp } from '../utils/test-app';

interface SyncState {
  changesToken: string;
  unreadNotifications: number;
  conversations: {
    conversationId: string;
    lastSeq: number;
    lastReadSeq: number;
    unreadCount: number;
  }[];
}

interface SyncChanges {
  messages: {
    id: string;
    conversationId: string;
    content: string | null;
    deleted: boolean;
    reactions: unknown[];
    pinned: boolean;
  }[];
  nextToken: string;
  hasMore: boolean;
}

describe('Offline sync (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  const state = async (user: TestUser) =>
    (await http().get('/api/v1/sync/state').set(bearer(user)).expect(200)).body as SyncState;

  const changes = async (user: TestUser, since: string, limit?: number) =>
    (
      await http()
        .get(
          `/api/v1/sync/changes?since=${since}${limit === undefined ? '' : `&limit=${String(limit)}`}`,
        )
        .set(bearer(user))
        .expect(200)
    ).body as SyncChanges;

  /** Pages through /sync/changes until caught up. */
  const drain = async (user: TestUser, since: string, limit?: number) => {
    const all: SyncChanges['messages'] = [];
    let token = since;
    for (let page = 0; page < 50; page++) {
      const result = await changes(user, token, limit);
      all.push(...result.messages);
      token = result.nextToken;
      if (!result.hasMore) break;
    }
    return { messages: all, token };
  };

  const createGroup = async (owner: TestUser, members: TestUser[]): Promise<string> =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'G', memberIds: members.map(({ id }) => id) })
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
    ).body as { id: string };

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
  });

  it('lists every conversation I am in with the positions to reconcile', async () => {
    const owner = await createUser(app);
    const me = await createUser(app);
    const group = await createGroup(owner, [me]);
    await send(owner, group, 'one');
    await send(owner, group, 'two');

    const snapshot = await state(me);
    expect(snapshot.conversations).toEqual([
      expect.objectContaining({
        conversationId: group,
        lastSeq: 3,
        lastReadSeq: 0,
        unreadCount: 3,
      }),
    ]);
    expect(snapshot.changesToken).toMatch(/^[\w-]+$/);

    await http()
      .delete(`/api/v1/conversations/${group}/members/${me.id}`)
      .set(bearer(owner))
      .expect(204);
    expect((await state(me)).conversations).toEqual([]);
  });

  it('reports new messages, edits, deletions, reactions and pins since a token', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const group = await createGroup(alice, [bob]);
    const first = await send(alice, group, 'first');
    const second = await send(alice, group, 'second');

    const initial = await drain(bob, (await state(bob)).changesToken);
    expect(initial.messages.map((m) => m.id)).toEqual(
      expect.arrayContaining([first.id, second.id]),
    );

    // Changes made while Bob's device is offline.
    await http()
      .patch(`/api/v1/conversations/${group}/messages/${first.id}`)
      .set(bearer(alice))
      .send({ content: 'first (edited)' })
      .expect(200);
    await http()
      .delete(`/api/v1/conversations/${group}/messages/${second.id}`)
      .set(bearer(alice))
      .expect(204);
    const third = await send(alice, group, 'third');
    await http()
      .post(`/api/v1/conversations/${group}/messages/${third.id}/reactions`)
      .set(bearer(alice))
      .send({ emoji: '🎉' })
      .expect(204);
    await http()
      .post(`/api/v1/conversations/${group}/messages/${third.id}/pin`)
      .set(bearer(alice))
      .expect(204);

    const delta = await drain(bob, initial.token);
    const byId = new Map(delta.messages.map((m) => [m.id, m]));
    expect(byId.get(first.id)?.content).toBe('first (edited)');
    expect(byId.get(second.id)).toMatchObject({ deleted: true, content: null });
    expect(byId.get(third.id)).toMatchObject({
      pinned: true,
      reactions: [expect.objectContaining({ emoji: '🎉' })],
    });
  });

  it('pages through large backlogs and only includes my conversations', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const stranger = await createUser(app);
    const group = await createGroup(alice, [bob]);
    const theirs = await createGroup(stranger, []);
    const token = (await state(bob)).changesToken;
    const sent: string[] = [];
    for (let index = 0; index < 7; index++)
      sent.push((await send(alice, group, `m${String(index)}`)).id);
    await send(stranger, theirs, 'not for bob');

    const first = await changes(bob, token, 3);
    expect(first.messages).toHaveLength(3);
    expect(first.hasMore).toBe(true);
    const all = await drain(bob, token, 3);
    expect(all.messages.every((m) => m.conversationId === group)).toBe(true);
    expect(sent.every((id) => all.messages.some((m) => m.id === id))).toBe(true);
  });

  it('never skips a change that committed late inside the overlap window', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const group = await createGroup(alice, [bob]);
    await send(alice, group, 'now');
    const caughtUp = await drain(bob, (await state(bob)).changesToken);

    // A transaction that started 5 s ago commits only now: its updated_at is in the past.
    const late = await prisma.$transaction(async (tx) => {
      const { lastSeq } = await tx.conversation.update({
        where: { id: group },
        data: { lastSeq: { increment: 1 } },
        select: { lastSeq: true },
      });
      return tx.message.create({
        data: {
          conversationId: group,
          senderId: alice.id,
          seq: lastSeq,
          content: 'late commit',
          clientMessageId: randomUUID(),
          updatedAt: new Date(Date.now() - 5_000),
        },
      });
    });

    const next = await drain(bob, caughtUp.token);
    expect(next.messages.map((m) => m.id)).toContain(late.id);
  });

  it('rejects malformed tokens', async () => {
    const user = await createUser(app);
    for (const since of ['garbage', encodeCursor({ t: 'yesterday', i: randomUUID() })]) {
      const res = await http()
        .get(`/api/v1/sync/changes?since=${since}`)
        .set(bearer(user))
        .expect(400);
      expect((res.body as { error: { code: string } }).error.code).toBe('INVALID_CURSOR');
    }
    await http().get('/api/v1/sync/changes').set(bearer(user)).expect(422);
  });

  it('refuses tokens older than 30 days, so the client rebuilds instead', async () => {
    const user = await createUser(app);
    const old = encodeCursor({
      t: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString(),
      i: randomUUID(),
    });
    const res = await http().get(`/api/v1/sync/changes?since=${old}`).set(bearer(user)).expect(410);
    expect((res.body as { error: { code: string } }).error.code).toBe('SYNC_TOKEN_EXPIRED');
    const recent = encodeCursor({
      t: new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString(),
      i: randomUUID(),
    });
    await http().get(`/api/v1/sync/changes?since=${recent}`).set(bearer(user)).expect(200);
  });
});
