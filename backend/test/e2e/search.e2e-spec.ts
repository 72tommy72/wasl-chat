import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { createTestApp } from '../utils/test-app';

interface Page<T> {
  data: T[];
  page?: { nextCursor: string | null; hasMore: boolean };
}

describe('Search (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());
  const q = encodeURIComponent;

  const openDirect = async (from: TestUser, to: TestUser): Promise<string> =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(from))
          .send({ type: 'DIRECT', userId: to.id })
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

  const searchMessages = async (user: TestUser, query: string, extra = '') =>
    (
      await http()
        .get(`/api/v1/search/messages?q=${q(query)}${extra}`)
        .set(bearer(user))
        .expect(200)
    ).body as Page<{ id: string; content: string }>;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('messages', () => {
    it('finds literal, case-insensitive substrings in my conversations only', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, bob);
      const tag = randomUUID().slice(0, 8);
      const hit = await send(alice, dm, `Launch ${tag} at NOON: 50% off`);
      await send(bob, dm, `launch ${tag} rehearsal, 500 off`);
      await send(bob, dm, 'unrelated');
      const elsewhere = await openDirect(outsider, await createUser(app));
      await send(outsider, elsewhere, `secret ${tag} plan`);

      const byTag = await searchMessages(alice, tag.toUpperCase());
      expect(byTag.data).toHaveLength(2);
      expect(byTag.data.every((m) => m.content.toLowerCase().includes(tag))).toBe(true);

      // "%" and "_" are characters, not wildcards.
      expect((await searchMessages(alice, '50%')).data.map((m) => m.id)).toEqual([hit.id]);
      expect((await searchMessages(alice, 'n_on')).data).toEqual([]);

      expect((await searchMessages(outsider, tag)).data.map((m) => m.content)).toEqual([
        `secret ${tag} plan`,
      ]);
    });

    it('works for Arabic and skips deleted, expired and system entries', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const arabic = await send(alice, dm, 'مرحبا بالعالم من القاهرة');
      const deleted = await send(alice, dm, 'القاهرة رسالة محذوفة');
      const expired = await send(alice, dm, 'القاهرة رسالة منتهية');
      await http()
        .delete(`/api/v1/conversations/${dm}/messages/${deleted.id}`)
        .set(bearer(alice))
        .expect(204);
      await prisma.message.update({
        where: { id: expired.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });

      expect((await searchMessages(bob, 'بالعالم')).data.map((m) => m.id)).toEqual([arabic.id]);
      expect((await searchMessages(bob, 'القاهرة')).data.map((m) => m.id)).toEqual([arabic.id]);
    });

    it('paginates newest first, scopes to a conversation, and validates the query', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, bob);
      const word = `w${randomUUID().slice(0, 6)}`;
      const ids: string[] = [];
      for (let index = 0; index < 3; index++)
        ids.push((await send(alice, dm, `${word} ${String(index)}`)).id);

      const first = await searchMessages(alice, word, '&limit=2');
      expect(first.data.map((m) => m.id)).toEqual([ids[2], ids[1]]);
      const second = await searchMessages(
        alice,
        word,
        `&limit=2&cursor=${first.page?.nextCursor ?? ''}`,
      );
      expect(second.data.map((m) => m.id)).toEqual([ids[0]]);
      expect(second.page?.hasMore).toBe(false);

      await send(alice, dm, 'ok go');
      expect((await searchMessages(alice, 'ok', `&conversationId=${dm}`)).data).toHaveLength(1);
      const tooShort = await http()
        .get('/api/v1/search/messages?q=ok')
        .set(bearer(alice))
        .expect(422);
      expect((tooShort.body as { error: { code: string } }).error.code).toBe('QUERY_TOO_SHORT');
      await http()
        .get(`/api/v1/search/messages?q=${word}&conversationId=${dm}`)
        .set(bearer(outsider))
        .expect(404);
      await http().get('/api/v1/search/messages').set(bearer(alice)).expect(422);
      await http()
        .get(`/api/v1/search/messages?q=${'x'.repeat(101)}`)
        .set(bearer(alice))
        .expect(422);
    });
  });

  describe('users', () => {
    it('matches username prefixes and display names, exact username first', async () => {
      const me = await createUser(app);
      const stem = `zq${randomUUID().slice(0, 5)}`;
      const exact = await createUser(app, { username: stem, displayName: 'Exact Person' });
      const prefixed = await createUser(app, {
        username: `${stem}_two`,
        displayName: 'Second Person',
      });
      const named = await createUser(app, { displayName: `Someone ${stem.toUpperCase()}` });
      await prisma.user.update({ where: { id: exact.id }, data: { lastSeenAt: new Date() } });

      const res = (await http().get(`/api/v1/search/users?q=${stem}`).set(bearer(me)).expect(200))
        .body as Page<{ id: string; username: string; lastSeenAt: string | null }>;
      expect(res.data[0]?.id).toBe(exact.id);
      expect(res.data.map((u) => u.id).sort()).toEqual([exact.id, prefixed.id, named.id].sort());
      expect(JSON.stringify(res)).not.toMatch(/email|passwordHash/);
      // Results reach strangers: no activity information.
      expect(res.data.every((u) => u.lastSeenAt === null)).toBe(true);
    });

    it('hides blocked, deactivated and suspended accounts, and myself', async () => {
      const me = await createUser(app);
      const stem = `yq${randomUUID().slice(0, 5)}`;
      const visible = await createUser(app, { displayName: `${stem} visible` });
      const blockedMe = await createUser(app, { displayName: `${stem} blocker` });
      const iBlocked = await createUser(app, { displayName: `${stem} blocked` });
      const gone = await createUser(app, { displayName: `${stem} gone` });
      const suspended = await createUser(app, { displayName: `${stem} suspended` });
      await http().post(`/api/v1/users/${me.id}/block`).set(bearer(blockedMe)).expect(204);
      await http().post(`/api/v1/users/${iBlocked.id}/block`).set(bearer(me)).expect(204);
      await prisma.user.update({ where: { id: gone.id }, data: { status: 'DEACTIVATED' } });
      await prisma.user.update({ where: { id: suspended.id }, data: { status: 'SUSPENDED' } });
      await prisma.user.update({ where: { id: me.id }, data: { displayName: `${stem} me` } });

      const res = (await http().get(`/api/v1/search/users?q=${stem}`).set(bearer(me)).expect(200))
        .body as Page<{ id: string }>;
      expect(res.data.map((u) => u.id)).toEqual([visible.id]);
      await http().get('/api/v1/search/users?q=a').set(bearer(me)).expect(422);
    });
  });

  describe('conversations', () => {
    it('finds my groups by title and my direct conversations by the contact name', async () => {
      const me = await createUser(app);
      const stem = `xq${randomUUID().slice(0, 5)}`;
      const contact = await createUser(app, { displayName: `${stem} Contact` });
      const stranger = await createUser(app);
      const dm = await openDirect(me, contact);
      const group = (
        (
          await http()
            .post('/api/v1/conversations')
            .set(bearer(me))
            .send({ type: 'GROUP', title: `Team ${stem}`, memberIds: [] })
            .expect(201)
        ).body as { id: string }
      ).id;
      await http()
        .post('/api/v1/conversations')
        .set(bearer(stranger))
        .send({ type: 'GROUP', title: `Their ${stem}`, memberIds: [] })
        .expect(201);

      const res = (
        await http().get(`/api/v1/search/conversations?q=${stem}`).set(bearer(me)).expect(200)
      ).body as Page<{ id: string; type: string; peer: { id: string } | null }>;
      expect(res.data.map((c) => c.id).sort()).toEqual([dm, group].sort());
      expect(res.data.find((c) => c.id === dm)?.peer?.id).toBe(contact.id);
    });
  });
});
