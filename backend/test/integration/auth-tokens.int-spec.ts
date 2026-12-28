import { Test } from '@nestjs/testing';

import { AuthModule } from '../../src/auth/auth.module';
import { OneTimeTokenService } from '../../src/auth/one-time-token.service';
import { SessionService } from '../../src/auth/session.service';
import { AppException } from '../../src/common/errors/app.exception';
import { EventsModule } from '../../src/common/events/events.module';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { JobsModule } from '../../src/jobs/jobs.module';
import { ConfigModule } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { validateEnv } from '../../src/config/env.validation';
import { resetDatabase } from '../utils/database';
import { insertUser } from '../utils/factories';

/** Concurrency guarantees of token handling, against the real database. */
describe('Session and one-time tokens (real PostgreSQL + Redis)', () => {
  let sessions: SessionService;
  let oneTime: OneTimeTokenService;
  let prisma: PrismaService;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, validate: validateEnv, ignoreEnvFile: true }),
        LoggerModule.forRoot({ pinoHttp: { level: 'silent' } }),
        EventsModule,
        JobsModule,
        AuthModule,
      ],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    sessions = app.get(SessionService);
    oneTime = app.get(OneTimeTokenService);
    prisma = app.get(PrismaService);
    close = () => app.close();
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await close();
  });

  const context = { userAgent: 'jest', ipAddress: '127.0.0.1' };

  it('lets exactly one of several concurrent rotations of the same refresh token win', async () => {
    const user = await insertUser(prisma);
    const { tokens } = await sessions.createSession(user, context);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => sessions.rotate(tokens.refreshToken.token, context)),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(
      rejected.every(
        (r) => r.reason instanceof AppException && r.reason.code === 'REFRESH_TOKEN_REUSED',
      ),
    ).toBe(true);
    // A concurrent race is not treated as theft: the session stays active.
    const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    expect(session.revokedAt).toBeNull();
    expect(await prisma.refreshToken.count({ where: { sessionId: session.id } })).toBe(2);
  });

  it('never extends a refresh token beyond the absolute session expiry', async () => {
    const user = await insertUser(prisma);
    const { sessionId, tokens } = await sessions.createSession(user, context);
    const soon = new Date(Date.now() + 60_000);
    await prisma.session.update({ where: { id: sessionId }, data: { expiresAt: soon } });

    const rotated = await sessions.rotate(tokens.refreshToken.token, context);

    expect(rotated.tokens.refreshToken.expiresAt.getTime()).toBeLessThanOrEqual(soon.getTime());
  });

  it('revokeAllForUser can spare the current session', async () => {
    const user = await insertUser(prisma);
    const current = await sessions.createSession(user, context);
    await sessions.createSession(user, context);
    await sessions.createSession(user, context);

    const revoked = await sessions.revokeAllForUser(user.id, 'PASSWORD_CHANGED', {
      exceptSessionId: current.sessionId,
    });

    expect(revoked).toHaveLength(2);
    const active = await sessions.listActive(user.id);
    expect(active.map((s) => s.id)).toEqual([current.sessionId]);
  });

  it('consumes a one-time token exactly once, even concurrently', async () => {
    const user = await insertUser(prisma);
    const token = await oneTime.issue(user.id, 'PASSWORD_RESET');

    const results = await Promise.all(
      Array.from({ length: 5 }, () => oneTime.consume(token, 'PASSWORD_RESET')),
    );

    expect(results.filter((userId) => userId === user.id)).toHaveLength(1);
    expect(results.filter((userId) => userId === null)).toHaveLength(4);
  });

  it('rejects one-time tokens for another purpose or after expiry', async () => {
    const user = await insertUser(prisma);
    const token = await oneTime.issue(user.id, 'EMAIL_VERIFICATION');

    await expect(oneTime.consume(token, 'PASSWORD_RESET')).resolves.toBeNull();

    await prisma.oneTimeToken.updateMany({
      where: { userId: user.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expect(oneTime.consume(token, 'EMAIL_VERIFICATION')).resolves.toBeNull();
  });
});
