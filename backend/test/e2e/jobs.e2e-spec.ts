import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { AuthMaintenanceService } from '../../src/auth/auth-maintenance.service';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { JobQueues } from '../../src/jobs/job-queues.service';
import { JobHandlers } from '../../src/jobs/job-workers.service';
import { MessagesService } from '../../src/messages/messages.service';
import { bearer, createUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { createTestApp } from '../utils/test-app';

async function eventually<T>(probe: () => Promise<T | null>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('Condition not met in time');
    await new Promise((done) => setTimeout(done, 25));
  }
}

describe('Background jobs (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let queues: JobQueues;
  let handlers: JobHandlers;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    queues = app.get(JobQueues);
    handlers = app.get(JobHandlers);
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
  });

  it('retries a failing job with backoff until it succeeds', async () => {
    let calls = 0;
    handlers.register('maintenance', 'delete-files', () => {
      calls += 1;
      return calls < 3 ? Promise.reject(new Error('storage hiccup')) : Promise.resolve();
    });

    const queued = await queues.add(
      'maintenance',
      'delete-files',
      { keys: [] },
      { jobId: `retry-${randomUUID()}`, attempts: 3, backoff: { type: 'fixed', delay: 20 } },
    );
    expect(queued).toBe(true);
    await eventually(() => Promise.resolve(calls === 3 ? true : null));
  });

  it('moves a job that exhausted its attempts to the dead-letter queue', async () => {
    handlers.register('media', 'thumbnail', () => Promise.reject(new Error('corrupt image')));
    const attachmentId = randomUUID();
    await queues.add(
      'media',
      'thumbnail',
      { attachmentId },
      { jobId: `dlq-${attachmentId}`, attempts: 2, backoff: { type: 'fixed', delay: 20 } },
    );

    const dead = await eventually(async () => {
      const jobs = await queues.queue('dead-letter').getJobs(['waiting', 'completed', 'delayed']);
      return (
        jobs.find((job) => (job.data as { jobId: string }).jobId === `dlq-${attachmentId}`) ?? null
      );
    });
    expect(dead.data).toMatchObject({
      queue: 'media',
      name: 'thumbnail',
      data: { attachmentId },
      failedReason: 'corrupt image',
      attempts: 2,
    });
  });

  it('never copies the payload of sensitive jobs (emails hold one-time links) to dead letters', async () => {
    handlers.register('email', 'send', () => Promise.reject(new Error('SMTP down')));
    const marker = randomUUID();
    const jobId = `mail-${randomUUID()}`;
    await queues.add(
      'email',
      'send',
      {
        to: 'someone@example.com',
        subject: 'Reset',
        text: `https://app.test/reset?token=${marker}`,
        html: '',
        template: 'password-reset',
      },
      { jobId, attempts: 1 },
    );
    const dead = await eventually(async () => {
      const jobs = await queues.queue('dead-letter').getJobs(['waiting', 'completed', 'delayed']);
      return jobs.find((job) => (job.data as { jobId: string }).jobId === jobId) ?? null;
    });
    expect(dead.data).toMatchObject({ queue: 'email', data: null, failedReason: 'SMTP down' });
    expect(JSON.stringify(dead.data)).not.toContain(marker);
  });

  it('registers the recurring maintenance schedules', async () => {
    const schedulers = await queues.queue('maintenance').getJobSchedulers();
    expect(schedulers.map((s) => s.key).sort()).toEqual(
      [
        'dispatch-due-scheduled',
        'purge-expired-auth',
        'purge-expired-messages',
        'purge-unattached',
      ].sort(),
    );
  });

  it('purges disappeared messages with their attachments, keeping the rest', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const dm = (
      (
        await request(app.getHttpServer())
          .post('/api/v1/conversations')
          .set(bearer(alice))
          .send({ type: 'DIRECT', userId: bob.id })
      ).body as { id: string }
    ).id;
    const send = async (content: string) =>
      (
        await request(app.getHttpServer())
          .post(`/api/v1/conversations/${dm}/messages`)
          .set(bearer(alice))
          .send({ clientMessageId: randomUUID(), content })
          .expect(201)
      ).body as { id: string };
    const gone = await send('gone');
    const kept = await send('kept');
    await prisma.message.update({
      where: { id: gone.id },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    await prisma.attachment.create({
      data: {
        conversationId: dm,
        uploaderId: alice.id,
        messageId: gone.id,
        kind: 'FILE',
        mimeType: 'application/pdf',
        fileName: 'x.pdf',
        sizeBytes: 1,
        sha256: '0'.repeat(64),
        storageKey: `attachments/test/${randomUUID()}`,
      },
    });

    expect(await app.get(MessagesService).purgeExpired()).toBeGreaterThanOrEqual(1);
    expect(await prisma.message.findUnique({ where: { id: gone.id } })).toBeNull();
    expect(await prisma.attachment.count({ where: { messageId: gone.id } })).toBe(0);
    expect(await prisma.message.findUnique({ where: { id: kept.id } })).not.toBeNull();
  });

  it('purges authentication records nobody can use any more', async () => {
    const user = await createUser(app);
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const ended = await prisma.session.create({
      data: {
        userId: user.id,
        expiresAt: new Date(Date.now() + 86_400_000),
        revokedAt: old,
        revokedReason: 'LOGOUT',
        createdAt: old,
      },
    });
    const active = await prisma.session.findFirstOrThrow({
      where: { userId: user.id, revokedAt: null },
    });

    await app.get(AuthMaintenanceService).purge();
    expect(await prisma.session.findUnique({ where: { id: ended.id } })).toBeNull();
    expect(await prisma.session.findUnique({ where: { id: active.id } })).not.toBeNull();
    await request(app.getHttpServer()).get('/api/v1/users/me').set(bearer(user)).expect(200);
  });
});
