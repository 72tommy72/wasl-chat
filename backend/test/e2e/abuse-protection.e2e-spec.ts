import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import sharp from 'sharp';
import request from 'supertest';

import { CAPTCHA, CaptchaVerifier } from '../../src/auth/captcha.verifier';
import { hashSubject } from '../../src/common/rate-limit/rate-limit.guard';
import { validateEnv, type EnvironmentVariables } from '../../src/config/env.validation';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../../src/infrastructure/redis/redis.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { EICAR, FakeCaptcha, FakeClamd } from '../utils/fake-servers';
import { clearRateLimits, createTestApp, fakeLogger } from '../utils/test-app';

const SECRET = 'turnstile-server-secret';

interface ErrorBody {
  error: { code: string; details?: { field?: string; rule?: string }[] };
}
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

/**
 * Abuse protections that depend on an outside service, against stand-ins speaking the same
 * protocols: a CAPTCHA after repeated failed sign-ins (instead of locking the owner out), and
 * malware scanning of uploads with ClamAV.
 */
describe('Abuse protection with CAPTCHA and malware scanning (e2e)', () => {
  const captcha = new FakeCaptcha();
  const clamd = new FakeClamd();
  let app: NestExpressApplication;
  const http = () => request(app.getHttpServer());

  const login = (email: string, password: string, captchaToken?: string) =>
    http()
      .post('/api/v1/auth/login')
      .send({ email, password, ...(captchaToken === undefined ? {} : { captchaToken }) });

  beforeAll(async () => {
    await Promise.all([captcha.start(), clamd.start()]);
    const env = validateEnv({
      ...process.env,
      RATE_LIMIT_ENABLED: 'true',
      CAPTCHA_PROVIDER: 'turnstile',
      CAPTCHA_SECRET: SECRET,
      CAPTCHA_AFTER_FAILURES: '3',
      MALWARE_SCANNER: 'clamav',
      CLAMAV_PORT: String(clamd.port),
    });
    const config = {
      get: (key: keyof EnvironmentVariables) => env[key],
    } as unknown as ConfigService<EnvironmentVariables, true>;
    app = await createTestApp({
      override: (builder) =>
        builder
          .overrideProvider(ConfigService)
          .useValue(config)
          .overrideProvider(CAPTCHA)
          .useValue(new CaptchaVerifier('turnstile', SECRET, fakeLogger(), captcha.url)),
    });
    await clearRateLimits(app);
  });

  afterAll(async () => {
    await clearRateLimits(app);
    await app.close();
    await Promise.all([captcha.stop(), clamd.stop()]);
  });

  describe('sign-in', () => {
    let owner: TestUser;

    beforeAll(async () => {
      owner = await createUser(app);
      for (let attempt = 0; attempt < 3; attempt++) {
        await login(owner.email, 'wrong-password-123').expect(401);
      }
    });

    it('asks for a CAPTCHA after repeated failures, even with the right password', async () => {
      const required = errorOf(await login(owner.email, owner.password).expect(403));
      expect(required).toMatchObject({
        code: 'CAPTCHA_REQUIRED',
        details: [{ field: 'captchaToken', rule: 'turnstile' }],
      });
      expect(errorOf(await login(owner.email, owner.password, 'forged').expect(403)).code).toBe(
        'CAPTCHA_INVALID',
      );
      // A solved CAPTCHA does not make a wrong password right.
      await login(owner.email, 'wrong-password-123', 'solved').expect(401);
      await login(owner.email, owner.password, 'solved').expect(200);
      expect(captcha.requests.at(-1)?.get('secret')).toBe(SECRET);
    });

    it('answers the same for unknown emails, and leaves other accounts alone', async () => {
      const unknown = `nobody-${String(Date.now())}@example.com`;
      for (let attempt = 0; attempt < 3; attempt++) {
        await login(unknown, 'wrong-password-123').expect(401);
      }
      expect(errorOf(await login(unknown, 'wrong-password-123').expect(403)).code).toBe(
        'CAPTCHA_REQUIRED',
      );
      const other = await createUser(app);
      await login(other.email, other.password).expect(200);
    });

    it('lets the owner in with a CAPTCHA while a distributed attack has the account locked', async () => {
      const victim = await createUser(app);
      // 100 failures in the hour: the plain per-email limit (no CAPTCHA) would answer 429.
      await app
        .get(RedisService)
        .client.set(
          `rl:auth:login-failures:email:${hashSubject(victim.email)}`,
          '100',
          'PX',
          60 * 60 * 1000,
        );
      await login(victim.email, victim.password, 'solved').expect(200);
      // Without the provider (outage), the plain limit applies again: locked, but not open.
      expect(
        errorOf(await login(victim.email, victim.password, 'provider-down').expect(429)).code,
      ).toBe('TOO_MANY_REQUESTS');
    });
  });

  describe('uploads', () => {
    let user: TestUser;
    let conversationId: string;

    const upload = (data: Buffer | string, fileName: string) =>
      http()
        .post(`/api/v1/conversations/${conversationId}/attachments`)
        .set(bearer(user))
        .attach('file', Buffer.from(data), { filename: fileName });

    beforeAll(async () => {
      user = await createUser(app);
      const peer = await createUser(app);
      conversationId = (
        (
          await http()
            .post('/api/v1/conversations')
            .set(bearer(user))
            .send({ type: 'DIRECT', userId: peer.id })
            .expect(201)
        ).body as { id: string }
      ).id;
    });

    beforeEach(() => {
      clamd.mode = 'normal';
    });

    it('refuses infected files and stores nothing', async () => {
      const refused = await upload(`notes\n${EICAR}\n`, 'notes.txt').expect(422);
      expect(errorOf(refused).code).toBe('MALWARE_DETECTED');
      expect(
        await app.get(PrismaService).attachment.count({ where: { uploaderId: user.id } }),
      ).toBe(0);

      await upload('just a shopping list\n', 'list.txt').expect(201);
      expect(clamd.scanned.at(-1)?.toString()).toBe('just a shopping list\n');
    });

    it('does not send images to the scanner (they are re-encoded instead)', async () => {
      const before = clamd.scanned.length;
      const png = await sharp({
        create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } },
      })
        .png()
        .toBuffer();
      await upload(png, 'pixel.png').expect(201);
      expect(clamd.scanned).toHaveLength(before);
    });

    it('refuses uploads while the scanner cannot answer (fails closed)', async () => {
      clamd.mode = 'size-limit';
      expect(errorOf(await upload('report\n', 'report.txt').expect(503)).code).toBe(
        'SCAN_UNAVAILABLE',
      );
    });
  });
});
