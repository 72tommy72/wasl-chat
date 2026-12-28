import { generateKeyPairSync } from 'node:crypto';

import { startupWarnings, validateEnv } from './env.validation';

/** A service account key as Firebase hands it out (with a throwaway RSA key). */
function serviceAccountJson(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return JSON.stringify({
    type: 'service_account',
    project_id: 'chat-test',
    client_email: 'push@chat-test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
}

const REQUIRED = {
  DATABASE_URL: 'postgresql://chat:chat@localhost:5432/chat',
  REDIS_URL: 'redis://localhost:6379/0',
  JWT_ACCESS_SECRET: 'x'.repeat(32),
};

function validationMessage(raw: Record<string, unknown>): string {
  try {
    validateEnv(raw);
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected validateEnv to throw');
}

describe('validateEnv', () => {
  it('applies defaults when only the required variables are set', () => {
    const env = validateEnv(REQUIRED);

    expect(env).toMatchObject({
      NODE_ENV: 'development',
      PORT: 3000,
      HOST: '0.0.0.0',
      LOG_LEVEL: 'info',
      LOG_FORMAT: 'json',
      CORS_ORIGINS: [],
      SWAGGER_ENABLED: false,
      TRUST_PROXY: false,
      JWT_ACCESS_TTL_SECONDS: 900,
      REFRESH_TOKEN_TTL_DAYS: 30,
      SESSION_MAX_AGE_DAYS: 90,
      RATE_LIMIT_ENABLED: true,
      MAIL_TRANSPORT: 'log',
      DATABASE_POOL_SIZE: 10,
      ...REQUIRED,
    });
  });

  it('converts numeric strings explicitly', () => {
    expect(validateEnv({ ...REQUIRED, PORT: '8080' }).PORT).toBe(8080);
  });

  it.each(['abc', '0', '65536', '3000.5'])('rejects PORT=%s', (port) => {
    expect(validationMessage({ ...REQUIRED, PORT: port })).toMatch(/PORT must/);
  });

  describe('booleans', () => {
    // class-transformer's implicit conversion would turn the string "false" into `true`.
    it.each([
      ['false', false],
      ['FALSE', false],
      ['0', false],
      ['true', true],
      [' True ', true],
      ['1', true],
    ])('parses SWAGGER_ENABLED=%j as %s', (raw, expected) => {
      expect(validateEnv({ ...REQUIRED, SWAGGER_ENABLED: raw }).SWAGGER_ENABLED).toBe(expected);
    });

    it('rejects values that are not clearly boolean', () => {
      expect(validationMessage({ ...REQUIRED, SWAGGER_ENABLED: 'yes' })).toContain(
        'SWAGGER_ENABLED must be "true" or "false"',
      );
    });
  });

  describe('CORS_ORIGINS', () => {
    it('parses a comma-separated list, ignoring whitespace and empty items', () => {
      const env = validateEnv({
        ...REQUIRED,
        CORS_ORIGINS: ' http://localhost:5173 , https://app.example.com,, ',
      });
      expect(env.CORS_ORIGINS).toEqual(['http://localhost:5173', 'https://app.example.com']);
    });

    it.each(['https://app.example.com/', 'https://app.example.com/path', '*', 'app.example.com'])(
      'rejects %j, which a browser Origin header would never match',
      (origin) => {
        expect(validationMessage({ ...REQUIRED, CORS_ORIGINS: origin })).toContain('CORS_ORIGINS');
      },
    );
  });

  it('treats empty strings as unset so defaults and required checks apply', () => {
    expect(validateEnv({ ...REQUIRED, PORT: '', CORS_ORIGINS: '' })).toMatchObject({
      PORT: 3000,
      CORS_ORIGINS: [],
    });
    expect(validationMessage({ ...REQUIRED, DATABASE_URL: '' })).toContain(
      'DATABASE_URL is required',
    );
  });

  it('reports every invalid variable at once', () => {
    const message = validationMessage({ NODE_ENV: 'staging', LOG_LEVEL: 'verbose' });

    expect(message).toContain('DATABASE_URL is required');
    expect(message).toContain('REDIS_URL is required');
    expect(message).toContain('NODE_ENV');
    expect(message).toContain('LOG_LEVEL');
  });

  it('rejects connection URLs with the wrong scheme', () => {
    const message = validationMessage({
      DATABASE_URL: 'mysql://root@localhost/chat',
      REDIS_URL: 'http://localhost:6379',
    });
    expect(message).toContain('DATABASE_URL must be a postgres:// or postgresql:// connection URL');
    expect(message).toContain('REDIS_URL must be a redis:// or rediss:// URL');
  });

  it('never includes submitted values in the error message', () => {
    const message = validationMessage({
      DATABASE_URL: 'mysql://admin:s3cr3t-password@db.internal/chat',
      REDIS_URL: 'http://:another-s3cret@cache.internal',
    });
    expect(message).not.toContain('s3cr3t-password');
    expect(message).not.toContain('another-s3cret');
  });

  it('refuses pretty (human-readable) logs in production', () => {
    expect(
      validationMessage({ ...REQUIRED, NODE_ENV: 'production', LOG_FORMAT: 'pretty' }),
    ).toContain('LOG_FORMAT=pretty is not allowed when NODE_ENV=production');
    expect(validateEnv({ ...REQUIRED, NODE_ENV: 'production' }).LOG_FORMAT).toBe('json');
  });

  describe('authentication settings', () => {
    it('requires a JWT secret of at least 32 characters', () => {
      const { JWT_ACCESS_SECRET: _omit, ...withoutSecret } = REQUIRED;
      expect(validationMessage(withoutSecret)).toContain('JWT_ACCESS_SECRET is required');
      expect(validationMessage({ ...REQUIRED, JWT_ACCESS_SECRET: 'short' })).toContain(
        'JWT_ACCESS_SECRET must be at least 32 characters',
      );
    });

    it('requires sessions to live at least as long as refresh tokens', () => {
      expect(
        validationMessage({
          ...REQUIRED,
          REFRESH_TOKEN_TTL_DAYS: '60',
          SESSION_MAX_AGE_DAYS: '30',
        }),
      ).toContain('SESSION_MAX_AGE_DAYS must be greater than or equal to REFRESH_TOKEN_TTL_DAYS');
    });
  });

  describe('mail settings', () => {
    it('requires SMTP_URL for the smtp transport', () => {
      expect(validationMessage({ ...REQUIRED, MAIL_TRANSPORT: 'smtp' })).toContain(
        'SMTP_URL is required when MAIL_TRANSPORT=smtp',
      );
      expect(
        validateEnv({
          ...REQUIRED,
          MAIL_TRANSPORT: 'smtp',
          SMTP_URL: 'smtps://u:p@smtp.example.com:465',
        }).MAIL_TRANSPORT,
      ).toBe('smtp');
    });

    it('refuses the in-memory transport in production', () => {
      expect(
        validationMessage({ ...REQUIRED, NODE_ENV: 'production', MAIL_TRANSPORT: 'memory' }),
      ).toContain('MAIL_TRANSPORT=memory is for tests only');
    });
  });

  describe('TRUST_PROXY', () => {
    it.each([
      ['false', false],
      ['true', true],
      ['1', 1],
      ['2', 2],
      ['loopback', 'loopback'],
      ['10.0.0.0/8, 192.168.1.1', '10.0.0.0/8, 192.168.1.1'],
    ])('parses %j', (raw, expected) => {
      expect(validateEnv({ ...REQUIRED, TRUST_PROXY: raw }).TRUST_PROXY).toEqual(expected);
    });

    it('rejects anything else', () => {
      expect(validationMessage({ ...REQUIRED, TRUST_PROXY: 'everyone' })).toContain(
        'TRUST_PROXY must be',
      );
    });
  });

  describe('production safety', () => {
    const production = { ...REQUIRED, NODE_ENV: 'production' };

    it('refuses the example secret from .env.example', () => {
      expect(
        validationMessage({
          ...production,
          JWT_ACCESS_SECRET: 'change-me-to-64-random-bytes-change-me-to-64-random-bytes',
        }),
      ).toContain('example value');
    });

    it('refuses to trust every proxy hop, but accepts a hop count', () => {
      expect(validationMessage({ ...production, TRUST_PROXY: 'true' })).toContain(
        'TRUST_PROXY=true',
      );
      expect(validateEnv({ ...production, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
      // Allowed outside production (local setups behind several dev proxies).
      expect(validateEnv({ ...REQUIRED, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true);
    });

    it('requires a usable Firebase service account for FCM pushes, and no memory transport', () => {
      expect(validationMessage({ ...REQUIRED, PUSH_TRANSPORT: 'fcm' })).toContain(
        'FCM_SERVICE_ACCOUNT is required',
      );
      const broken = validationMessage({
        ...REQUIRED,
        PUSH_TRANSPORT: 'fcm',
        FCM_SERVICE_ACCOUNT: '{"project_id":"p","client_email":"a@b","private_key":"secret-value"}',
      });
      expect(broken).toContain('FCM_SERVICE_ACCOUNT must be a service account JSON key');
      // The value is a secret: never echoed.
      expect(broken).not.toContain('secret-value');
      const json = serviceAccountJson();
      for (const value of [json, Buffer.from(json).toString('base64')]) {
        expect(
          validateEnv({ ...REQUIRED, PUSH_TRANSPORT: 'fcm', FCM_SERVICE_ACCOUNT: value })
            .PUSH_TRANSPORT,
        ).toBe('fcm');
      }
      expect(validationMessage({ ...production, PUSH_TRANSPORT: 'memory' })).toContain(
        'PUSH_TRANSPORT=memory',
      );
    });

    it('warns about risky but valid production settings', () => {
      const risky = startupWarnings(
        validateEnv({ ...production, SWAGGER_ENABLED: 'true', MAIL_TRANSPORT: 'log' }),
      );
      expect(risky.join('\n')).toMatch(
        /SWAGGER_ENABLED[\s\S]*MAIL_TRANSPORT=log[\s\S]*PUSH_TRANSPORT=log[\s\S]*CORS/,
      );

      const hardened = validateEnv({
        ...production,
        PUSH_TRANSPORT: 'fcm',
        FCM_SERVICE_ACCOUNT: serviceAccountJson(),
        MAIL_TRANSPORT: 'smtp',
        SMTP_URL: 'smtps://user:pass@smtp.example.com:465',
        CORS_ORIGINS: 'https://app.example.com',
        METRICS_TOKEN: 'm'.repeat(32),
      });
      expect(startupWarnings(hardened)).toEqual([]);
      // Development is meant to be convenient: no warnings.
      expect(startupWarnings(validateEnv({ ...REQUIRED, SWAGGER_ENABLED: 'true' }))).toEqual([]);
    });
  });
});
