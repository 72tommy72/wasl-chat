import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { DomainEvents } from '../../src/common/events/domain-events';
import { encodeCursor } from '../../src/common/pagination/cursor';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { insertMessage } from '../utils/factories';
import { createTestApp } from '../utils/test-app';

interface ErrorBody {
  error: { code: string; details?: { field: string; rule: string }[] };
}
const codeOf = (res: request.Response): string => (res.body as ErrorBody).error.code;

interface Member {
  user: { id: string; lastSeenAt: string | null };
  role: 'OWNER' | 'ADMIN' | 'MEMBER';
  lastReadSeq: number;
}

interface Conversation {
  id: string;
  type: 'DIRECT' | 'GROUP';
  title: string | null;
  description: string | null;
  peer: { id: string; lastSeenAt: string | null } | null;
  memberCount: number;
  myRole: string;
  lastSeq: number;
  lastReadSeq: number;
  unreadCount: number;
  mutedUntil: string | null;
  messageTtlSeconds: number | null;
  lastMessage: {
    seq: number;
    type: string;
    content: string | null;
    deleted: boolean;
    systemEvent: Record<string, unknown> | null;
  } | null;
  lastActivityAt: string;
}

interface Detail extends Conversation {
  members: Member[];
}

interface ConversationPage {
  data: Conversation[];
  page: { nextCursor: string | null; hasMore: boolean };
}

const MISSING_ID = '0190a2b6-0000-7000-8000-000000000000';

describe('Conversations (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  const openDirect = (from: TestUser, to: { id: string }) =>
    http().post('/api/v1/conversations').set(bearer(from)).send({ type: 'DIRECT', userId: to.id });

  const createGroup = async (
    owner: TestUser,
    members: { id: string }[],
    title = 'Team',
  ): Promise<Detail> =>
    (
      await http()
        .post('/api/v1/conversations')
        .set(bearer(owner))
        .send({ type: 'GROUP', title, memberIds: members.map(({ id }) => id) })
        .expect(201)
    ).body as Detail;

  const detail = async (viewer: TestUser, conversationId: string): Promise<Detail> =>
    (await http().get(`/api/v1/conversations/${conversationId}`).set(bearer(viewer)).expect(200))
      .body as Detail;

  const roleOf = (conversation: Detail, userId: string) =>
    conversation.members.find((member) => member.user.id === userId)?.role;

  const systemEvents = async (conversationId: string) =>
    (
      await prisma.message.findMany({
        where: { conversationId, type: 'SYSTEM' },
        orderBy: { seq: 'asc' },
        select: { systemEvent: true },
      })
    ).map((row) => row.systemEvent as { event: string });

  /** Members added straight to the database, to set up large groups quickly. */
  const addMembersDirectly = async (conversationId: string, count: number) => {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const users = await prisma.user.createManyAndReturn({
      data: Array.from({ length: count }, (_, index) => ({
        email: `bulk_${suffix}_${String(index)}@example.com`,
        username: `bulk_${suffix}_${String(index)}`.slice(0, 30),
        displayName: `Bulk ${String(index)}`,
        passwordHash: 'not-a-real-hash',
      })),
      select: { id: true },
    });
    await prisma.conversationMember.createMany({
      data: users.map(({ id }) => ({ conversationId, userId: id })),
    });
    return users;
  };

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('direct conversations', () => {
    it('is created once (201) and returned to both sides afterwards (200)', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);

      const created = await openDirect(alice, bob).expect(201);
      const body = created.body as Detail;
      expect(body).toMatchObject({
        type: 'DIRECT',
        title: null,
        memberCount: 2,
        myRole: 'MEMBER',
        lastSeq: 0,
        unreadCount: 0,
        lastMessage: null,
        peer: { id: bob.id },
      });
      expect(body.members.map((member) => member.user.id).sort()).toEqual(
        [alice.id, bob.id].sort(),
      );

      const again = await openDirect(alice, bob).expect(200);
      expect((again.body as Detail).id).toBe(body.id);
      const fromBob = await openDirect(bob, alice).expect(200);
      expect((fromBob.body as Detail).id).toBe(body.id);
      expect((fromBob.body as Detail).peer?.id).toBe(alice.id);
    });

    it('stays unique under concurrent requests from both sides', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);

      const responses = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          index % 2 === 0 ? openDirect(alice, bob) : openDirect(bob, alice),
        ),
      );

      expect(responses.map((res) => res.status).filter((status) => status === 201)).toHaveLength(1);
      expect(responses.every((res) => [200, 201].includes(res.status))).toBe(true);
      expect(new Set(responses.map((res) => (res.body as Detail).id)).size).toBe(1);
      expect(
        await prisma.conversation.count({
          where: { type: 'DIRECT', members: { some: { userId: alice.id } } },
        }),
      ).toBe(1);
    });

    it('refuses yourself (422), unknown or deleted users (404) and malformed input (422)', async () => {
      const alice = await createUser(app);
      const gone = await createUser(app);
      await http()
        .post('/api/v1/users/me/deactivate')
        .set(bearer(gone))
        .send({ password: gone.password })
        .expect(204);

      expect(codeOf(await openDirect(alice, alice).expect(422))).toBe('CANNOT_MESSAGE_SELF');
      expect(codeOf(await openDirect(alice, { id: MISSING_ID }).expect(404))).toBe(
        'USER_NOT_FOUND',
      );
      expect(codeOf(await openDirect(alice, gone).expect(404))).toBe('USER_NOT_FOUND');

      const noUser = await http()
        .post('/api/v1/conversations')
        .set(bearer(alice))
        .send({ type: 'DIRECT' })
        .expect(422);
      expect((noUser.body as ErrorBody).error.details?.[0]?.field).toBe('userId');
      await http()
        .post('/api/v1/conversations')
        .set(bearer(alice))
        .send({ type: 'CHANNEL', userId: gone.id })
        .expect(422);
    });

    it('cannot be started across a block in either direction, but existing history stays', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const carol = await createUser(app);

      await http().post(`/api/v1/users/${alice.id}/block`).set(bearer(bob)).expect(204);
      expect(codeOf(await openDirect(alice, bob).expect(403))).toBe('USER_BLOCKED');
      expect(codeOf(await openDirect(bob, alice).expect(403))).toBe('USER_BLOCKED');

      const existing = (await openDirect(alice, carol).expect(201)).body as Detail;
      await http().post(`/api/v1/users/${alice.id}/block`).set(bearer(carol)).expect(204);
      const reopened = (await openDirect(alice, carol).expect(200)).body as Detail;
      expect(reopened.id).toBe(existing.id);
      // Blocked: the peer's last seen is hidden.
      expect(reopened.peer?.lastSeenAt).toBeNull();
    });

    it('only groups have titles, members and leaving', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = (await openDirect(alice, bob).expect(201)).body as Detail;

      const rename = await http()
        .patch(`/api/v1/conversations/${dm.id}`)
        .set(bearer(alice))
        .send({ title: 'Nope' })
        .expect(422);
      expect(codeOf(rename)).toBe('NOT_A_GROUP');
      const add = await http()
        .post(`/api/v1/conversations/${dm.id}/members`)
        .set(bearer(alice))
        .send({ userIds: [MISSING_ID] })
        .expect(422);
      expect(codeOf(add)).toBe('NOT_A_GROUP');
      expect(
        codeOf(
          await http().post(`/api/v1/conversations/${dm.id}/leave`).set(bearer(bob)).expect(422),
        ),
      ).toBe('NOT_A_GROUP');

      // Disappearing messages can be set by either participant.
      const ttl = await http()
        .patch(`/api/v1/conversations/${dm.id}`)
        .set(bearer(bob))
        .send({ messageTtlSeconds: 3600 })
        .expect(200);
      expect((ttl.body as Detail).messageTtlSeconds).toBe(3600);
      expect(await systemEvents(dm.id)).toEqual([
        { event: 'disappearing_messages_changed', ttlSeconds: 3600 },
      ]);
    });
  });

  describe('groups', () => {
    it('creates a group with the creator as owner and a "created" timeline entry', async () => {
      const owner = await createUser(app);
      const bob = await createUser(app);
      const carol = await createUser(app);

      // Yourself in the list is ignored; duplicates are a client bug and rejected.
      const duplicates = await http()
        .post('/api/v1/conversations')
        .set(bearer(owner))
        .send({ type: 'GROUP', title: 'Dup', memberIds: [bob.id, bob.id] })
        .expect(422);
      expect((duplicates.body as ErrorBody).error.details?.[0]?.field).toBe('memberIds');

      const group = await createGroup(owner, [bob, carol, owner], '  Backend team  ');

      expect(group).toMatchObject({
        type: 'GROUP',
        title: 'Backend team',
        memberCount: 3,
        myRole: 'OWNER',
        lastSeq: 1,
        lastReadSeq: 1,
        unreadCount: 0,
        lastMessage: {
          seq: 1,
          type: 'SYSTEM',
          content: null,
          systemEvent: { event: 'group_created', title: 'Backend team' },
        },
      });
      expect(roleOf(group, bob.id)).toBe('MEMBER');
      const asBob = await detail(bob, group.id);
      expect(asBob).toMatchObject({ myRole: 'MEMBER', unreadCount: 1, lastReadSeq: 0 });
    });

    it('refuses unknown users (422 with details) and blocked users (403)', async () => {
      const owner = await createUser(app);
      const blocker = await createUser(app);

      const unknown = await http()
        .post('/api/v1/conversations')
        .set(bearer(owner))
        .send({ type: 'GROUP', title: 'X', memberIds: [MISSING_ID] })
        .expect(422);
      expect(codeOf(unknown)).toBe('INVALID_MEMBERS');
      expect((unknown.body as ErrorBody).error.details).toEqual([
        expect.objectContaining({ field: 'userIds', rule: 'userExists' }),
      ]);

      await http().post(`/api/v1/users/${owner.id}/block`).set(bearer(blocker)).expect(204);
      const blocked = await http()
        .post('/api/v1/conversations')
        .set(bearer(owner))
        .send({ type: 'GROUP', title: 'X', memberIds: [blocker.id] })
        .expect(403);
      expect(codeOf(blocked)).toBe('USER_BLOCKED');

      const noTitle = await http()
        .post('/api/v1/conversations')
        .set(bearer(owner))
        .send({ type: 'GROUP', title: '   ', memberIds: [] })
        .expect(422);
      expect((noTitle.body as ErrorBody).error.details?.[0]?.field).toBe('title');
    });

    it('is invisible to non-members: 404, never 403', async () => {
      const owner = await createUser(app);
      const outsider = await createUser(app);
      const group = await createGroup(owner, []);

      for (const res of [
        await http().get(`/api/v1/conversations/${group.id}`).set(bearer(outsider)),
        await http()
          .patch(`/api/v1/conversations/${group.id}`)
          .set(bearer(outsider))
          .send({ title: 'Hijacked' }),
        await http()
          .post(`/api/v1/conversations/${group.id}/members`)
          .set(bearer(outsider))
          .send({ userIds: [outsider.id] }),
        await http().post(`/api/v1/conversations/${group.id}/leave`).set(bearer(outsider)),
        await http()
          .put(`/api/v1/conversations/${group.id}/mute`)
          .set(bearer(outsider))
          .send({ until: null }),
        await http().get(`/api/v1/conversations/${MISSING_ID}`).set(bearer(outsider)),
      ]) {
        expect(res.status).toBe(404);
        expect(codeOf(res)).toBe('CONVERSATION_NOT_FOUND');
      }
      await http().get('/api/v1/conversations/not-a-uuid').set(bearer(outsider)).expect(400);
      await http().get(`/api/v1/conversations/${group.id}`).expect(401);
      expect((await detail(owner, group.id)).title).toBe('Team');
    });

    it('enforces the role matrix for settings and membership', async () => {
      const owner = await createUser(app);
      const admin = await createUser(app);
      const member = await createUser(app);
      const other = await createUser(app);
      const newcomer = await createUser(app);
      const group = await createGroup(owner, [admin, member, other]);
      const base = `/api/v1/conversations/${group.id}`;

      await http()
        .patch(`${base}/members/${admin.id}`)
        .set(bearer(owner))
        .send({ role: 'ADMIN' })
        .expect(200);

      // Members: no settings, no membership changes.
      for (const res of [
        await http().patch(base).set(bearer(member)).send({ title: 'Mine' }),
        await http().patch(base).set(bearer(member)).send({ messageTtlSeconds: 60 }),
        await http()
          .post(`${base}/members`)
          .set(bearer(member))
          .send({ userIds: [newcomer.id] }),
        await http().delete(`${base}/members/${other.id}`).set(bearer(member)),
      ]) {
        expect(res.status).toBe(403);
        expect(codeOf(res)).toBe('INSUFFICIENT_GROUP_ROLE');
      }

      // Admins: settings and members, but not other admins, the owner, or roles.
      await http().patch(base).set(bearer(admin)).send({ title: 'Renamed' }).expect(200);
      await http()
        .post(`${base}/members`)
        .set(bearer(admin))
        .send({ userIds: [newcomer.id] })
        .expect(200);
      await http().delete(`${base}/members/${newcomer.id}`).set(bearer(admin)).expect(204);
      await http()
        .patch(`${base}/members/${other.id}`)
        .set(bearer(owner))
        .send({ role: 'ADMIN' })
        .expect(200);
      for (const res of [
        await http().delete(`${base}/members/${other.id}`).set(bearer(admin)),
        await http().delete(`${base}/members/${owner.id}`).set(bearer(admin)),
        await http()
          .patch(`${base}/members/${member.id}`)
          .set(bearer(admin))
          .send({ role: 'ADMIN' }),
        await http()
          .post(`${base}/transfer-ownership`)
          .set(bearer(admin))
          .send({ userId: admin.id }),
      ]) {
        expect(res.status).toBe(403);
        expect(codeOf(res)).toBe('INSUFFICIENT_GROUP_ROLE');
      }

      // Owner: anyone, but the owner role itself moves only by transfer.
      await http().delete(`${base}/members/${other.id}`).set(bearer(owner)).expect(204);
      const own = await http()
        .patch(`${base}/members/${owner.id}`)
        .set(bearer(owner))
        .send({ role: 'MEMBER' })
        .expect(422);
      expect(codeOf(own)).toBe('OWNERSHIP_TRANSFER_REQUIRED');
      const notMember = await http()
        .patch(`${base}/members/${newcomer.id}`)
        .set(bearer(owner))
        .send({ role: 'ADMIN' })
        .expect(404);
      expect(codeOf(notMember)).toBe('MEMBER_NOT_FOUND');
      await http()
        .patch(`${base}/members/${admin.id}`)
        .set(bearer(owner))
        .send({ role: 'OWNER' })
        .expect(422);

      const final = await detail(owner, group.id);
      expect(final.title).toBe('Renamed');
      expect(final.members.map((m) => [m.user.id, m.role])).toEqual([
        [owner.id, 'OWNER'],
        [admin.id, 'ADMIN'],
        [member.id, 'MEMBER'],
      ]);
      expect((await systemEvents(group.id)).map((event) => event.event)).toEqual([
        'group_created',
        'role_changed',
        'title_changed',
        'members_added',
        'member_removed',
        'role_changed',
        'member_removed',
      ]);
    });

    it('updates settings, ignores no-op changes and validates input', async () => {
      const owner = await createUser(app);
      const group = await createGroup(owner, []);
      const base = `/api/v1/conversations/${group.id}`;

      const updated = (
        await http()
          .patch(base)
          .set(bearer(owner))
          .send({ title: 'Ops', description: 'On-call', messageTtlSeconds: 86_400 })
          .expect(200)
      ).body as Detail;
      expect(updated).toMatchObject({
        title: 'Ops',
        description: 'On-call',
        messageTtlSeconds: 86_400,
        lastSeq: 4,
      });

      const same = (
        await http()
          .patch(base)
          .set(bearer(owner))
          .send({ title: 'Ops', messageTtlSeconds: 86_400 })
          .expect(200)
      ).body as Detail;
      expect(same.lastSeq).toBe(4);

      const cleared = (
        await http()
          .patch(base)
          .set(bearer(owner))
          .send({ description: '', messageTtlSeconds: null })
          .expect(200)
      ).body as Detail;
      expect(cleared).toMatchObject({ description: null, messageTtlSeconds: null, lastSeq: 6 });

      for (const body of [
        { title: null },
        { title: '' },
        { title: 'x'.repeat(101) },
        { messageTtlSeconds: 1 },
        { messageTtlSeconds: 1.5 },
        { messageTtlSeconds: '60' },
        { role: 'OWNER' },
      ]) {
        const res = await http().patch(base).set(bearer(owner)).send(body);
        expect(res.status).toBe(422);
      }
    });

    it('adds members idempotently; newcomers start caught up', async () => {
      const owner = await createUser(app);
      const bob = await createUser(app);
      const carol = await createUser(app);
      const group = await createGroup(owner, [bob]);
      const added: unknown[] = [];
      const unsubscribe = app.get(DomainEvents).on('conversation.members-added', (payload) => {
        added.push(payload);
      });

      const res = await http()
        .post(`/api/v1/conversations/${group.id}/members`)
        .set(bearer(owner))
        .send({ userIds: [carol.id, bob.id] })
        .expect(200);
      expect((res.body as Detail).memberCount).toBe(3);
      await http()
        .post(`/api/v1/conversations/${group.id}/members`)
        .set(bearer(owner))
        .send({ userIds: [carol.id] })
        .expect(200);

      const asCarol = await detail(carol, group.id);
      // Seq 1 created the group, seq 2 added Carol: only the latter is unread for her.
      expect(asCarol).toMatchObject({ lastSeq: 2, lastReadSeq: 1, unreadCount: 1 });
      expect(await systemEvents(group.id)).toEqual([
        { event: 'group_created', title: 'Team' },
        { event: 'members_added', userIds: [carol.id] },
      ]);
      await new Promise((resolve) => setImmediate(resolve));
      unsubscribe();
      expect(added).toEqual([{ conversationId: group.id, actorId: owner.id, userIds: [carol.id] }]);
    });

    it(`caps groups at 256 members, also under concurrent additions`, async () => {
      const owner = await createUser(app);
      const group = await createGroup(owner, []);
      await addMembersDirectly(group.id, 254);
      const [first, second, third] = await Promise.all([
        createUser(app),
        createUser(app),
        createUser(app),
      ]);

      const tooMany = await http()
        .post(`/api/v1/conversations/${group.id}/members`)
        .set(bearer(owner))
        .send({ userIds: [first.id, second.id] });
      expect(tooMany.status).toBe(409);
      expect(codeOf(tooMany)).toBe('GROUP_FULL');

      // 255 members: two concurrent requests for the last seat, exactly one wins.
      const results = await Promise.all(
        [first, second].map((user) =>
          http()
            .post(`/api/v1/conversations/${group.id}/members`)
            .set(bearer(owner))
            .send({ userIds: [user.id] }),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await prisma.conversationMember.count({ where: { conversationId: group.id } })).toBe(
        256,
      );
      expect(
        (
          await http()
            .post(`/api/v1/conversations/${group.id}/members`)
            .set(bearer(owner))
            .send({ userIds: [third.id] })
        ).status,
      ).toBe(409);
    });

    it('transfers ownership; the previous owner becomes an admin', async () => {
      const owner = await createUser(app);
      const bob = await createUser(app);
      const outsider = await createUser(app);
      const group = await createGroup(owner, [bob]);
      const base = `/api/v1/conversations/${group.id}`;

      const missing = await http()
        .post(`${base}/transfer-ownership`)
        .set(bearer(owner))
        .send({ userId: outsider.id })
        .expect(404);
      expect(codeOf(missing)).toBe('MEMBER_NOT_FOUND');

      const res = (
        await http()
          .post(`${base}/transfer-ownership`)
          .set(bearer(owner))
          .send({ userId: bob.id })
          .expect(200)
      ).body as Detail;
      expect(res.myRole).toBe('ADMIN');
      expect(roleOf(res, bob.id)).toBe('OWNER');

      const back = await http()
        .post(`${base}/transfer-ownership`)
        .set(bearer(owner))
        .send({ userId: owner.id })
        .expect(403);
      expect(codeOf(back)).toBe('INSUFFICIENT_GROUP_ROLE');
    });
  });

  describe('leaving', () => {
    it('passes ownership to the longest-standing admin, else the longest-standing member', async () => {
      const owner = await createUser(app);
      const early = await createUser(app);
      const late = await createUser(app);
      const group = await createGroup(owner, [early]);
      const base = `/api/v1/conversations/${group.id}`;
      await http()
        .post(`${base}/members`)
        .set(bearer(owner))
        .send({ userIds: [late.id] })
        .expect(200);
      await http()
        .patch(`${base}/members/${late.id}`)
        .set(bearer(owner))
        .send({ role: 'ADMIN' })
        .expect(200);

      await http().post(`${base}/leave`).set(bearer(owner)).expect(204);
      let state = await detail(early, group.id);
      expect(roleOf(state, late.id)).toBe('OWNER');
      expect(roleOf(state, early.id)).toBe('MEMBER');

      // No admin left: the longest-standing member takes over. DELETE on yourself is leaving.
      await http().delete(`${base}/members/${late.id}`).set(bearer(late)).expect(204);
      state = await detail(early, group.id);
      expect(state.members.map((m) => [m.user.id, m.role])).toEqual([[early.id, 'OWNER']]);

      // The last member leaves: the group stays (for moderation), with nobody in it.
      await http().post(`${base}/leave`).set(bearer(early)).expect(204);
      expect(await prisma.conversationMember.count({ where: { conversationId: group.id } })).toBe(
        0,
      );
      await http().post(`${base}/leave`).set(bearer(early)).expect(404);
      expect((await systemEvents(group.id)).map((e) => e.event)).toEqual([
        'group_created',
        'members_added',
        'role_changed',
        'member_left',
        'ownership_transferred',
        'member_left',
        'ownership_transferred',
        'member_left',
      ]);
    });

    it('keeps exactly one owner when the owner and the only admin leave at once', async () => {
      const owner = await createUser(app);
      const admin = await createUser(app);
      const member = await createUser(app);
      const group = await createGroup(owner, [admin, member]);
      const base = `/api/v1/conversations/${group.id}`;
      await http()
        .patch(`${base}/members/${admin.id}`)
        .set(bearer(owner))
        .send({ role: 'ADMIN' })
        .expect(200);

      const results = await Promise.all([
        http().post(`${base}/leave`).set(bearer(owner)),
        http().post(`${base}/leave`).set(bearer(admin)),
      ]);

      expect(results.map((r) => r.status)).toEqual([204, 204]);
      const remaining = await prisma.conversationMember.findMany({
        where: { conversationId: group.id },
        select: { userId: true, role: true },
      });
      expect(remaining).toEqual([{ userId: member.id, role: 'OWNER' }]);
    });

    it('removes deactivated accounts from their groups, keeping direct conversations', async () => {
      const owner = await createUser(app);
      const bob = await createUser(app);
      const group = await createGroup(owner, [bob]);
      const dm = (await openDirect(owner, bob).expect(201)).body as Detail;

      await http()
        .post('/api/v1/users/me/deactivate')
        .set(bearer(owner))
        .send({ password: owner.password })
        .expect(204);

      // The leave runs after the deactivation commits (domain event): poll briefly.
      const deadline = Date.now() + 2_000;
      let roles: { userId: string; role: string }[] = [];
      while (Date.now() < deadline) {
        roles = await prisma.conversationMember.findMany({
          where: { conversationId: group.id },
          select: { userId: true, role: true },
        });
        if (roles.length === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(roles).toEqual([{ userId: bob.id, role: 'OWNER' }]);
      const asBob = await detail(bob, dm.id);
      expect(asBob.peer).toMatchObject({ id: owner.id, active: false });
    });
  });

  describe('list', () => {
    it('sorts by latest activity with stable cursor pagination', async () => {
      const me = await createUser(app);
      const peers = await Promise.all([createUser(app), createUser(app), createUser(app)]);
      const ids: string[] = [];
      for (const peer of peers) {
        ids.push(((await openDirect(me, peer).expect(201)).body as Detail).id);
      }
      // A new message moves the oldest conversation to the top.
      await insertMessage(prisma, ids[0] ?? '', peers[0].id, 'bump');

      const first = (await http().get('/api/v1/conversations?limit=2').set(bearer(me)).expect(200))
        .body as ConversationPage;
      expect(first.data.map((c) => c.id)).toEqual([ids[0], ids[2]]);
      expect(first.page.hasMore).toBe(true);

      const second = (
        await http()
          .get(`/api/v1/conversations?limit=2&cursor=${first.page.nextCursor ?? ''}`)
          .set(bearer(me))
          .expect(200)
      ).body as ConversationPage;
      expect(second.data.map((c) => c.id)).toEqual([ids[1]]);
      expect(second.page).toEqual({ nextCursor: null, hasMore: false });

      for (const cursor of ['garbage', encodeCursor({ t: 'not-a-date', i: MISSING_ID })]) {
        const bad = await http()
          .get(`/api/v1/conversations?cursor=${cursor}`)
          .set(bearer(me))
          .expect(400);
        expect(codeOf(bad)).toBe('INVALID_CURSOR');
      }
      await http().get('/api/v1/conversations?limit=0').set(bearer(me)).expect(422);
    });

    it('shows unread counts and a preview of the latest visible message', async () => {
      const me = await createUser(app);
      const peer = await createUser(app);
      const dm = ((await openDirect(me, peer).expect(201)).body as Detail).id;
      await insertMessage(prisma, dm, peer.id, 'first');
      const long = `${'é'.repeat(199)}😀😀`;
      const latest = await insertMessage(prisma, dm, peer.id, long);

      let [item] = (
        (await http().get('/api/v1/conversations').set(bearer(me)).expect(200))
          .body as ConversationPage
      ).data;
      expect(item).toMatchObject({ lastSeq: 2, unreadCount: 2, peer: { id: peer.id } });
      // 200 code points, the emoji intact, then an ellipsis.
      expect(item?.lastMessage?.content).toBe(`${'é'.repeat(199)}😀…`);

      // Deleted: the preview shows the deletion. Expired or thread replies: skipped.
      await prisma.message.update({
        where: { id: latest.id },
        data: { deletedAt: new Date(), content: null },
      });
      [item] = (
        (await http().get('/api/v1/conversations').set(bearer(me)).expect(200))
          .body as ConversationPage
      ).data;
      expect(item?.lastMessage).toMatchObject({ seq: 2, deleted: true, content: null });

      await prisma.message.update({
        where: { id: latest.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      const third = await insertMessage(prisma, dm, peer.id, 'in a thread');
      await prisma.message.update({
        where: { id: third.id },
        data: {
          threadRootId: (
            await prisma.message.findFirstOrThrow({ where: { conversationId: dm, seq: 1 } })
          ).id,
        },
      });
      [item] = (
        (await http().get('/api/v1/conversations').set(bearer(me)).expect(200))
          .body as ConversationPage
      ).data;
      expect(item?.lastMessage).toMatchObject({ seq: 1, content: 'first' });
    });

    it('mutes until a time; null or a past time unmutes', async () => {
      const me = await createUser(app);
      const peer = await createUser(app);
      const dm = ((await openDirect(me, peer).expect(201)).body as Detail).id;
      const until = new Date(Date.now() + 3_600_000).toISOString();

      await http()
        .put(`/api/v1/conversations/${dm}/mute`)
        .set(bearer(me))
        .send({ until })
        .expect(204);
      expect((await detail(me, dm)).mutedUntil).toBe(until);
      expect((await detail(peer, dm)).mutedUntil).toBeNull();

      await http()
        .put(`/api/v1/conversations/${dm}/mute`)
        .set(bearer(me))
        .send({ until: '2001-01-01T00:00:00Z' })
        .expect(204);
      expect((await detail(me, dm)).mutedUntil).toBeNull();

      await http()
        .put(`/api/v1/conversations/${dm}/mute`)
        .set(bearer(me))
        .send({ until })
        .expect(204);
      await http()
        .put(`/api/v1/conversations/${dm}/mute`)
        .set(bearer(me))
        .send({ until: null })
        .expect(204);
      expect((await detail(me, dm)).mutedUntil).toBeNull();

      for (const body of [{}, { until: 'tomorrow' }, { until: 123 }]) {
        expect(
          (await http().put(`/api/v1/conversations/${dm}/mute`).set(bearer(me)).send(body)).status,
        ).toBe(422);
      }
    });

    it('hides last seen of group members with a block relation to the viewer', async () => {
      const owner = await createUser(app);
      const friend = await createUser(app);
      const foe = await createUser(app);
      await prisma.user.updateMany({
        where: { id: { in: [friend.id, foe.id] } },
        data: { lastSeenAt: new Date() },
      });
      const group = await createGroup(owner, [friend, foe]);
      await http().post(`/api/v1/users/${owner.id}/block`).set(bearer(foe)).expect(204);

      const state = await detail(owner, group.id);
      const seen = (id: string) => state.members.find((m) => m.user.id === id)?.user.lastSeenAt;
      expect(seen(friend.id)).not.toBeNull();
      expect(seen(foe.id)).toBeNull();
    });
  });
});
