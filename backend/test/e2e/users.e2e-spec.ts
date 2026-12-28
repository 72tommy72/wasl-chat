import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { encodeCursor } from '../../src/common/pagination/cursor';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { createTestApp } from '../utils/test-app';

interface ErrorBody {
  error: { code: string; details?: { field: string }[] };
}
const codeOf = (res: request.Response): string => (res.body as ErrorBody).error.code;

interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  lastSeenAt: string | null;
  active: boolean;
}

describe('Users (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('my profile', () => {
    it('returns private fields only to the owner', async () => {
      const me = await createUser(app);
      const res = await http().get('/api/v1/users/me').set(bearer(me)).expect(200);

      expect(res.body).toMatchObject({
        id: me.id,
        email: me.email,
        username: me.username,
        emailVerified: true,
      });
      expect(res.text).not.toMatch(/passwordHash|argon2/);
    });

    it('updates username, display name and bio; empty bio clears it', async () => {
      const me = await createUser(app);
      const newName = `new_${me.username}`.slice(0, 30);

      const updated = await http()
        .patch('/api/v1/users/me')
        .set(bearer(me))
        .send({ username: newName.toUpperCase(), displayName: '  Mohamed  ', bio: 'Backend dev' })
        .expect(200);
      expect(updated.body).toMatchObject({
        username: newName,
        displayName: 'Mohamed',
        bio: 'Backend dev',
      });

      const cleared = await http()
        .patch('/api/v1/users/me')
        .set(bearer(me))
        .send({ bio: '' })
        .expect(200);
      expect(cleared.body).toMatchObject({ bio: null });
    });

    it('refuses a taken username (409) and privileged fields (422)', async () => {
      const me = await createUser(app);
      const other = await createUser(app);

      const taken = await http()
        .patch('/api/v1/users/me')
        .set(bearer(me))
        .send({ username: other.username });
      expect(taken.status).toBe(409);
      expect(codeOf(taken)).toBe('USERNAME_TAKEN');

      const escalation = await http()
        .patch('/api/v1/users/me')
        .set(bearer(me))
        .send({ role: 'ADMIN', status: 'ACTIVE', email: 'x@example.com', emailVerifiedAt: null });
      expect(escalation.status).toBe(422);
      expect(
        ((escalation.body as ErrorBody).error.details ?? []).map((d) => d.field).sort(),
      ).toEqual(['email', 'emailVerifiedAt', 'role', 'status']);
      const row = await prisma.user.findUniqueOrThrow({ where: { id: me.id } });
      expect(row.role).toBe('USER');
    });
  });

  describe('public profiles', () => {
    it('is reachable by id and by username, without private fields', async () => {
      const viewer = await createUser(app);
      const target = await createUser(app);

      const byId = await http().get(`/api/v1/users/${target.id}`).set(bearer(viewer)).expect(200);
      const byName = await http()
        .get(`/api/v1/users/by-username/${target.username}`)
        .set(bearer(viewer))
        .expect(200);

      expect(byId.body).toEqual(byName.body);
      expect(byId.body).toMatchObject({ id: target.id, username: target.username, active: true });
      expect(byId.text).not.toContain(target.email);
    });

    it('answers 404 for unknown users and 400 for malformed ids', async () => {
      const viewer = await createUser(app);
      const missing = await http()
        .get('/api/v1/users/0190a2b6-0000-7000-8000-000000000000')
        .set(bearer(viewer))
        .expect(404);
      expect(codeOf(missing)).toBe('USER_NOT_FOUND');
      await http().get('/api/v1/users/not-a-uuid').set(bearer(viewer)).expect(400);
    });

    it('requires authentication', async () => {
      const target = await createUser(app);
      await http().get(`/api/v1/users/${target.id}`).expect(401);
    });
  });

  describe('blocking', () => {
    let alice: TestUser;
    let bob: TestUser;

    beforeEach(async () => {
      alice = await createUser(app);
      bob = await createUser(app);
      await prisma.user.update({ where: { id: bob.id }, data: { lastSeenAt: new Date() } });
      await prisma.user.update({ where: { id: alice.id }, data: { lastSeenAt: new Date() } });
    });

    it('blocks idempotently, lists, and unblocks', async () => {
      await http().post(`/api/v1/users/${bob.id}/block`).set(bearer(alice)).expect(204);
      await http().post(`/api/v1/users/${bob.id}/block`).set(bearer(alice)).expect(204);

      const list = await http().get('/api/v1/users/me/blocks').set(bearer(alice)).expect(200);
      expect((list.body as { data: { id: string }[] }).data.map((u) => u.id)).toEqual([bob.id]);

      await http().delete(`/api/v1/users/${bob.id}/block`).set(bearer(alice)).expect(204);
      await http().delete(`/api/v1/users/${bob.id}/block`).set(bearer(alice)).expect(204);
      const after = await http().get('/api/v1/users/me/blocks').set(bearer(alice)).expect(200);
      expect((after.body as { data: unknown[] }).data).toHaveLength(0);
    });

    it('shows last seen to contacts only, and hides it in both directions after a block', async () => {
      const profile = async (viewer: TestUser, target: TestUser) =>
        (await http().get(`/api/v1/users/${target.id}`).set(bearer(viewer)).expect(200))
          .body as PublicUser;
      // Strangers (no shared conversation) never see it.
      expect((await profile(alice, bob)).lastSeenAt).toBeNull();

      await http()
        .post('/api/v1/conversations')
        .set(bearer(alice))
        .send({ type: 'DIRECT', userId: bob.id })
        .expect(201);
      const before = await profile(alice, bob);
      expect(before.lastSeenAt).not.toBeNull();

      await http().post(`/api/v1/users/${bob.id}/block`).set(bearer(alice)).expect(204);

      const aliceView = (await http().get(`/api/v1/users/${bob.id}`).set(bearer(alice)))
        .body as PublicUser;
      const bobView = (await http().get(`/api/v1/users/${alice.id}`).set(bearer(bob)))
        .body as PublicUser;
      expect(aliceView.lastSeenAt).toBeNull();
      expect(bobView.lastSeenAt).toBeNull();
    });

    it('cannot block yourself or a nonexistent user', async () => {
      const self = await http()
        .post(`/api/v1/users/${alice.id}/block`)
        .set(bearer(alice))
        .expect(422);
      expect(codeOf(self)).toBe('CANNOT_BLOCK_SELF');
      await http()
        .post('/api/v1/users/0190a2b6-0000-7000-8000-000000000000/block')
        .set(bearer(alice))
        .expect(404);
    });

    it('paginates the block list with a cursor', async () => {
      const targets = await Promise.all([createUser(app), createUser(app), createUser(app)]);
      for (const target of targets) {
        await http().post(`/api/v1/users/${target.id}/block`).set(bearer(alice)).expect(204);
      }

      const first = (
        await http().get('/api/v1/users/me/blocks?limit=2').set(bearer(alice)).expect(200)
      ).body as {
        data: { id: string }[];
        page: { nextCursor: string | null; hasMore: boolean };
      };
      expect(first.data).toHaveLength(2);
      expect(first.page.hasMore).toBe(true);
      const second = (
        await http()
          .get(`/api/v1/users/me/blocks?limit=2&cursor=${String(first.page.nextCursor)}`)
          .set(bearer(alice))
          .expect(200)
      ).body as { data: { id: string }[]; page: { hasMore: boolean } };
      expect(second.data).toHaveLength(1);
      expect(second.page.hasMore).toBe(false);
      expect(new Set([...first.data, ...second.data].map((u) => u.id))).toEqual(
        new Set(targets.map((t) => t.id)),
      );

      // Well-formed JSON with an invalid date must not reach the database (500).
      for (const cursor of [
        'garbage',
        encodeCursor({ t: 'not-a-date', i: alice.id }),
        encodeCursor({ t: new Date().toISOString(), i: 'not-a-uuid' }),
      ]) {
        const bad = await http()
          .get(`/api/v1/users/me/blocks?cursor=${cursor}`)
          .set(bearer(alice))
          .expect(400);
        expect(codeOf(bad)).toBe('INVALID_CURSOR');
      }
    });
  });

  describe('account deactivation', () => {
    it('anonymises the profile, ends every session and frees the email', async () => {
      const user = await createUser(app);
      const viewer = await createUser(app);

      const wrong = await http()
        .post('/api/v1/users/me/deactivate')
        .set(bearer(user))
        .send({ password: 'nope-nope-nope' });
      expect(wrong.status).toBe(403);

      await http()
        .post('/api/v1/users/me/deactivate')
        .set(bearer(user))
        .send({ password: user.password })
        .expect(204);

      await http().get('/api/v1/users/me').set(bearer(user)).expect(401);
      await http()
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password })
        .expect(401);
      const profile = (await http().get(`/api/v1/users/${user.id}`).set(bearer(viewer)).expect(200))
        .body as PublicUser;
      expect(profile).toMatchObject({
        displayName: 'Deleted account',
        active: false,
        lastSeenAt: null,
      });

      // The address can be registered again.
      await createUser(app, { email: user.email });
    });
  });

  describe('admin: account status', () => {
    it('suspends (ending sessions) and reactivates; non-admins are refused', async () => {
      const admin = await createUser(app, { role: 'ADMIN' });
      const user = await createUser(app);

      const forbidden = await http()
        .patch(`/api/v1/admin/users/${admin.id}/status`)
        .set(bearer(user))
        .send({ status: 'SUSPENDED' })
        .expect(403);
      expect(codeOf(forbidden)).toBe('INSUFFICIENT_ROLE');

      await http()
        .patch(`/api/v1/admin/users/${user.id}/status`)
        .set(bearer(admin))
        .send({ status: 'SUSPENDED' })
        .expect(200);
      expect(codeOf(await http().get('/api/v1/users/me').set(bearer(user)))).toBe(
        'SESSION_REVOKED',
      );
      expect(
        codeOf(
          await http()
            .post('/api/v1/auth/login')
            .send({ email: user.email, password: user.password }),
        ),
      ).toBe('ACCOUNT_SUSPENDED');

      await http()
        .patch(`/api/v1/admin/users/${user.id}/status`)
        .set(bearer(admin))
        .send({ status: 'ACTIVE' })
        .expect(200);
      await http()
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password })
        .expect(200);
    });

    it('cannot set DEACTIVATED through the admin API, nor change your own status', async () => {
      const admin = await createUser(app, { role: 'ADMIN' });
      await http()
        .patch(`/api/v1/admin/users/${admin.id}/status`)
        .set(bearer(admin))
        .send({ status: 'SUSPENDED' })
        .expect(422);
      const user = await createUser(app);
      await http()
        .patch(`/api/v1/admin/users/${user.id}/status`)
        .set(bearer(admin))
        .send({ status: 'DEACTIVATED' })
        .expect(422);
    });
  });
});
