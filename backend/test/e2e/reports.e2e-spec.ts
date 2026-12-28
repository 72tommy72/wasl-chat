import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { bearer, createUser, type TestUser } from '../utils/auth';
import { createTestApp } from '../utils/test-app';

interface Report {
  id: string;
  status: string;
  category: string;
  details: string | null;
  reporter: { id: string };
  targetUser: { id: string } | null;
  messageId: string | null;
  messageContent: string | null;
  messageDeleted: boolean | null;
  conversationId: string | null;
  openReportsAgainstUser: number;
  resolution: string | null;
  resolvedById: string | null;
}

const codeOf = (res: request.Response) => (res.body as { error: { code: string } }).error.code;

describe('Abuse reports and moderation (e2e)', () => {
  let app: NestExpressApplication;
  let admin: TestUser;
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
      (
        await http()
          .post(`/api/v1/conversations/${conversationId}/messages`)
          .set(bearer(user))
          .send({ clientMessageId: randomUUID(), content })
          .expect(201)
      ).body as { id: string }
    ).id;

  const report = (user: TestUser, body: Record<string, unknown>) =>
    http().post('/api/v1/reports').set(bearer(user)).send(body);

  const adminGet = async (id: string) =>
    (await http().get(`/api/v1/admin/reports/${id}`).set(bearer(admin)).expect(200)).body as Report;

  beforeAll(async () => {
    app = await createTestApp();
    admin = await createUser(app, { role: 'ADMIN' });
  });

  afterAll(async () => {
    await app.close();
  });

  it('reports a message with its sender and keeps the text as evidence', async () => {
    const [alice, bob, stranger] = await Promise.all([
      createUser(app),
      createUser(app),
      createUser(app),
    ]);
    const dm = await direct(alice, bob);
    const messageId = await send(alice, dm, 'you will regret this');

    const filed = await report(bob, {
      messageId,
      category: 'HARASSMENT',
      details: 'Threats after I said no',
    }).expect(201);
    const id = (filed.body as { id: string }).id;
    expect(filed.body).toMatchObject({ id, status: 'OPEN' });
    // Filing again returns the open report.
    expect(
      (
        (await report(bob, { messageId, category: 'HARASSMENT' }).expect(200)).body as {
          id: string;
        }
      ).id,
    ).toBe(id);

    expect(codeOf(await report(stranger, { messageId, category: 'SPAM' }).expect(404))).toBe(
      'MESSAGE_NOT_FOUND',
    );
    expect(codeOf(await report(alice, { messageId, category: 'SPAM' }).expect(422))).toBe(
      'CANNOT_REPORT_SELF',
    );
    expect(codeOf(await report(bob, { category: 'SPAM' }).expect(422))).toBe('VALIDATION_FAILED');
    await report(bob, { messageId, category: 'NOT_A_CATEGORY' }).expect(422);

    await http().get('/api/v1/admin/reports').set(bearer(bob)).expect(403);
    const queue = (await http().get('/api/v1/admin/reports').set(bearer(admin)).expect(200))
      .body as { data: Report[] };
    expect(queue.data.find((item) => item.id === id)).toMatchObject({
      category: 'HARASSMENT',
      details: 'Threats after I said no',
      reporter: { id: bob.id },
      targetUser: { id: alice.id },
      messageContent: 'you will regret this',
      messageDeleted: false,
      conversationId: dm,
      openReportsAgainstUser: 1,
    });

    // The sender deleting the message does not destroy the evidence.
    await http()
      .delete(`/api/v1/conversations/${dm}/messages/${messageId}`)
      .set(bearer(alice))
      .expect(204);
    expect(await adminGet(id)).toMatchObject({
      messageContent: 'you will regret this',
      messageDeleted: true,
    });
  });

  it('creates one report when the same one is filed at the same moment, and a new one once decided', async () => {
    const [reporter, rude] = await Promise.all([createUser(app), createUser(app)]);
    const filings = await Promise.all(
      Array.from({ length: 5 }, () => report(reporter, { userId: rude.id, category: 'SPAM' })),
    );
    const ids = new Set(filings.map((res) => (res.body as { id: string }).id));
    expect(ids.size).toBe(1);
    expect(filings.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 201]);

    const [first] = [...ids];
    await http()
      .patch(`/api/v1/admin/reports/${String(first)}`)
      .set(bearer(admin))
      .send({ status: 'DISMISSED' })
      .expect(200);
    const again = await report(reporter, { userId: rude.id, category: 'SPAM' }).expect(201);
    expect((again.body as { id: string }).id).not.toBe(first);
  });

  it('lets an admin delete the message for everyone and suspend the sender', async () => {
    const [spammer, victim] = await Promise.all([createUser(app), createUser(app)]);
    const dm = await direct(spammer, victim);
    const messageId = await send(spammer, dm, 'cheap watches here');
    const { id } = (await report(victim, { messageId, category: 'SPAM' }).expect(201)).body as {
      id: string;
    };

    const decided = (
      await http()
        .patch(`/api/v1/admin/reports/${id}`)
        .set(bearer(admin))
        .send({
          status: 'RESOLVED',
          resolution: 'Spam campaign',
          deleteMessage: true,
          suspendUser: true,
        })
        .expect(200)
    ).body as Report;
    expect(decided).toMatchObject({
      status: 'RESOLVED',
      resolution: 'Spam campaign',
      resolvedById: admin.id,
      messageDeleted: true,
    });

    const seen = (
      await http()
        .get(`/api/v1/conversations/${dm}/messages/${messageId}`)
        .set(bearer(victim))
        .expect(200)
    ).body as { content: string | null; deleted: boolean };
    expect(seen.content).toBeNull();
    expect(
      codeOf(
        await http()
          .post('/api/v1/auth/login')
          .send({ email: spammer.email, password: spammer.password })
          .expect(403),
      ),
    ).toBe('ACCOUNT_SUSPENDED');

    expect(
      codeOf(
        await http()
          .patch(`/api/v1/admin/reports/${id}`)
          .set(bearer(admin))
          .send({ status: 'DISMISSED' })
          .expect(409),
      ),
    ).toBe('REPORT_ALREADY_CLOSED');
    const closed = (
      await http().get('/api/v1/admin/reports?status=RESOLVED').set(bearer(admin)).expect(200)
    ).body as { data: Report[] };
    expect(closed.data.map((item) => item.id)).toContain(id);
  });

  it('reports users (and blocks them on request) and groups; dismissed reports change nothing', async () => {
    const [reporter, rude, owner, outsider] = await Promise.all([
      createUser(app),
      createUser(app),
      createUser(app),
      createUser(app),
    ]);
    const filed = (
      await report(reporter, { userId: rude.id, category: 'IMPERSONATION', block: true }).expect(
        201,
      )
    ).body as { id: string };
    const blocks = (await http().get('/api/v1/users/me/blocks').set(bearer(reporter)).expect(200))
      .body as { data: { id: string }[] };
    expect(blocks.data.map(({ id }) => id)).toContain(rude.id);
    await report(reporter, { userId: randomUUID(), category: 'SPAM' }).expect(404);

    const group = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(owner))
          .send({ type: 'GROUP', title: 'Shady deals', memberIds: [reporter.id] })
          .expect(201)
      ).body as { id: string }
    ).id;
    const groupReport = (
      await report(reporter, { conversationId: group, category: 'SCAM' }).expect(201)
    ).body as { id: string };
    expect(await adminGet(groupReport.id)).toMatchObject({
      conversationId: group,
      targetUser: null,
    });
    await report(outsider, { conversationId: group, category: 'SCAM' }).expect(404);
    const dm = await direct(reporter, owner);
    expect(
      codeOf(await report(reporter, { conversationId: dm, category: 'SPAM' }).expect(422)),
    ).toBe('NOT_A_GROUP');

    const dismissed = (
      await http()
        .patch(`/api/v1/admin/reports/${filed.id}`)
        .set(bearer(admin))
        .send({ status: 'DISMISSED', resolution: 'Parody account' })
        .expect(200)
    ).body as Report;
    expect(dismissed.status).toBe('DISMISSED');
    await http()
      .post('/api/v1/auth/login')
      .send({ email: rude.email, password: rude.password })
      .expect(200);
  });
});
