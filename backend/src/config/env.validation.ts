import { plainToInstance, Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  MinLength,
  validateSync,
  type ValidationError,
} from 'class-validator';

import { parseServiceAccount } from '../push/transports/google-service-account';

export const NODE_ENVS = ['development', 'test', 'production'] as const;
export type NodeEnv = (typeof NODE_ENVS)[number];

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LOG_FORMATS = ['json', 'pretty'] as const;
export type LogFormat = (typeof LOG_FORMATS)[number];

export const MAIL_TRANSPORTS = ['log', 'smtp', 'memory'] as const;
export type MailTransportName = (typeof MAIL_TRANSPORTS)[number];

export const CAPTCHA_PROVIDERS = ['none', 'turnstile', 'hcaptcha'] as const;
export type CaptchaProviderName = (typeof CAPTCHA_PROVIDERS)[number];

export const MALWARE_SCANNERS = ['none', 'clamav'] as const;
export type MalwareScannerName = (typeof MALWARE_SCANNERS)[number];

export const PUSH_TRANSPORTS = ['log', 'fcm', 'memory'] as const;
export type PushTransportName = (typeof PUSH_TRANSPORTS)[number];

export const STORAGE_DRIVERS = ['local', 's3'] as const;
export type StorageDriver = (typeof STORAGE_DRIVERS)[number];

/** scheme://host[:port] with no path, query, trailing slash or wildcard — what browsers send in `Origin`. */
const ORIGIN_PATTERN = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i;

/** Express `trust proxy`: `false`, `loopback`, a hop count, or a comma-separated list of addresses/subnets. */
export type TrustProxySetting = boolean | number | string;

/**
 * Environment variables accepted by the application.
 *
 * Every variable is validated at startup; the process refuses to boot on invalid configuration.
 * Values are converted explicitly (never with class-transformer's implicit conversion, which
 * would turn the string "false" into `true`).
 */
export class EnvironmentVariables {
  @IsIn(NODE_ENVS)
  NODE_ENV: NodeEnv = 'development';

  // class-validator runs the decorator closest to the property first; with stopAtFirstError the
  // type check must come first so "abc" reports "must be an integer", not a range error.
  @Type(() => Number)
  @Max(65535)
  @Min(1)
  @IsInt()
  PORT = 3000;

  @IsString()
  @MinLength(1)
  HOST = '0.0.0.0';

  @Transform(({ value }) => parseTrustProxy(value))
  @IsDefined()
  TRUST_PROXY: TrustProxySetting = false;

  @IsIn(LOG_LEVELS)
  LOG_LEVEL: LogLevel = 'info';

  @IsIn(LOG_FORMATS)
  LOG_FORMAT: LogFormat = 'json';

  @IsDefined({ message: 'DATABASE_URL is required' })
  @Matches(/^postgres(ql)?:\/\/.+/, {
    message: 'DATABASE_URL must be a postgres:// or postgresql:// connection URL',
  })
  DATABASE_URL!: string;

  @Type(() => Number)
  @Max(200)
  @Min(1)
  @IsInt()
  DATABASE_POOL_SIZE = 10;

  @IsDefined({ message: 'REDIS_URL is required' })
  @Matches(/^rediss?:\/\/.+/, { message: 'REDIS_URL must be a redis:// or rediss:// URL' })
  REDIS_URL!: string;

  /**
   * Route Socket.IO broadcasts through Redis pub/sub so events reach sockets on every instance.
   * Required as soon as more than one API instance runs; harmless with one.
   */
  @Transform(({ value }) => parseBoolean(value))
  @IsBoolean({ message: 'SOCKET_IO_REDIS_ADAPTER must be "true" or "false"' })
  SOCKET_IO_REDIS_ADAPTER = true;

  @Transform(({ value }) => parseList(value))
  @Matches(ORIGIN_PATTERN, {
    each: true,
    message:
      'CORS_ORIGINS must be a comma-separated list of origins like https://app.example.com (no path, trailing slash or wildcard)',
  })
  CORS_ORIGINS: string[] = [];

  @Transform(({ value }) => parseBoolean(value))
  @IsBoolean({ message: 'SWAGGER_ENABLED must be "true" or "false"' })
  SWAGGER_ENABLED = false;

  // ─── Authentication ─────────────────────────────────────────────────────────────────────

  @IsDefined({ message: 'JWT_ACCESS_SECRET is required' })
  @MinLength(32, {
    message: 'JWT_ACCESS_SECRET must be at least 32 characters (use 64 random bytes)',
  })
  JWT_ACCESS_SECRET!: string;

  @Type(() => Number)
  @Max(3600)
  @Min(60)
  @IsInt()
  JWT_ACCESS_TTL_SECONDS = 900;

  @Type(() => Number)
  @Max(365)
  @Min(1)
  @IsInt()
  REFRESH_TOKEN_TTL_DAYS = 30;

  @Type(() => Number)
  @Max(730)
  @Min(1)
  @IsInt()
  SESSION_MAX_AGE_DAYS = 90;

  @Transform(({ value }) => parseBoolean(value))
  @IsBoolean({ message: 'RATE_LIMIT_ENABLED must be "true" or "false"' })
  RATE_LIMIT_ENABLED = true;

  /**
   * Multiplies every rate-limit window's allowance (default 1). Local demos and manual testing
   * sign in from one address many times, so `.env.example` sets 5; production leaves it at 1.
   */
  @Type(() => Number)
  @Max(100)
  @Min(1)
  @IsInt()
  RATE_LIMIT_SCALE = 1;

  /**
   * CAPTCHA asked for at sign-in after repeated failures for an account (docs/auth.md). With
   * `none`, too many failures lock the account for up to an hour instead.
   */
  @IsIn(CAPTCHA_PROVIDERS)
  CAPTCHA_PROVIDER: CaptchaProviderName = 'none';

  /** Server-side secret of the CAPTCHA provider; required unless CAPTCHA_PROVIDER=none. */
  @IsOptional()
  @IsString()
  @MinLength(8, { message: 'CAPTCHA_SECRET must be at least 8 characters' })
  CAPTCHA_SECRET?: string;

  /** Failed sign-ins for an account (per hour) after which a CAPTCHA is required. */
  @Type(() => Number)
  @Max(50)
  @Min(1)
  @IsInt()
  CAPTCHA_AFTER_FAILURES = 5;

  // ─── Email ──────────────────────────────────────────────────────────────────────────────

  /** Base URL of the web client; links in emails point there (e.g. /verify-email?token=…). */
  @Matches(/^https?:\/\/[^\s/]+(\/[^\s]*)?$/, { message: 'WEB_APP_URL must be an http(s) URL' })
  WEB_APP_URL = 'http://localhost:5173';

  @IsIn(MAIL_TRANSPORTS)
  MAIL_TRANSPORT: MailTransportName = 'log';

  @IsString()
  @MinLength(3)
  MAIL_FROM = 'Chat <no-reply@chat.local>';

  @IsOptional()
  @Matches(/^smtps?:\/\/.+/, { message: 'SMTP_URL must be an smtp:// or smtps:// URL' })
  SMTP_URL?: string;

  // ─── Push notifications ─────────────────────────────────────────────────────────────────

  /** `fcm` in production; `log` writes pushes to the log; `memory` is for tests. */
  @IsIn(PUSH_TRANSPORTS)
  PUSH_TRANSPORT: PushTransportName = 'log';

  /**
   * Firebase service account key (the downloaded JSON file's content, raw or base64-encoded).
   * Required when PUSH_TRANSPORT=fcm. Never logged.
   */
  @IsOptional()
  @IsString()
  FCM_SERVICE_ACCOUNT?: string;

  // ─── Files ──────────────────────────────────────────────────────────────────────────────

  @IsIn(STORAGE_DRIVERS)
  STORAGE_DRIVER: StorageDriver = 'local';

  /** Directory for STORAGE_DRIVER=local (created on demand). */
  @IsString()
  @MinLength(1)
  STORAGE_LOCAL_DIR = './storage';

  /** Bucket for STORAGE_DRIVER=s3 (required then). Keep it private: downloads go through the API. */
  @IsOptional()
  @Matches(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, {
    message: 'S3_BUCKET must be a valid bucket name',
  })
  S3_BUCKET?: string;

  @IsString()
  @MinLength(1)
  S3_REGION = 'us-east-1';

  /** S3-compatible services (Cloudflare R2, MinIO, …); unset for AWS S3. */
  @IsOptional()
  @Matches(/^https?:\/\/[^\s/]+\/?$/, {
    message: 'S3_ENDPOINT must be an http(s) URL without a path',
  })
  S3_ENDPOINT?: string;

  @Transform(({ value }) => parseBoolean(value))
  @IsBoolean({ message: 'S3_FORCE_PATH_STYLE must be "true" or "false"' })
  S3_FORCE_PATH_STYLE = false;

  /** Static credentials; unset to use the AWS default chain (IAM role, profile, …). */
  @IsOptional()
  @IsString()
  S3_ACCESS_KEY_ID?: string;

  @IsOptional()
  @IsString()
  S3_SECRET_ACCESS_KEY?: string;

  /**
   * Total bytes of attachments one user may keep (uploads and forwarded copies). 0 disables the
   * quota. Default: 2 GiB.
   */
  @Type(() => Number)
  @Min(0)
  @IsInt()
  STORAGE_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;

  /**
   * Key for signed attachment URLs. Optional: derived from JWT_ACCESS_SECRET when unset. Set it
   * separately to rotate one without invalidating the other.
   */
  @IsOptional()
  @MinLength(32, { message: 'MEDIA_URL_SECRET must be at least 32 characters' })
  MEDIA_URL_SECRET?: string;

  /**
   * Malware scanning of uploads (files, audio, video; images are re-encoded instead). `clamav`
   * streams each upload to clamd (INSTREAM) and refuses it when the scanner is unavailable.
   */
  @IsIn(MALWARE_SCANNERS)
  MALWARE_SCANNER: MalwareScannerName = 'none';

  @IsString()
  @MinLength(1)
  CLAMAV_HOST = '127.0.0.1';

  @Type(() => Number)
  @Max(65535)
  @Min(1)
  @IsInt()
  CLAMAV_PORT = 3310;

  // ─── Background jobs & observability ────────────────────────────────────────────────────

  /** Run BullMQ workers in this process. Disable to run them in a dedicated worker process. */
  @Transform(({ value }) => parseBoolean(value))
  @IsBoolean({ message: 'QUEUE_WORKERS_ENABLED must be "true" or "false"' })
  QUEUE_WORKERS_ENABLED = true;

  /**
   * Worker processes only: serve `/health` and `/metrics` on this port (job metrics exist only
   * where the jobs run). Unset: the worker has no HTTP server.
   */
  @IsOptional()
  @Type(() => Number)
  @Max(65535)
  @Min(1)
  @IsInt()
  WORKER_HTTP_PORT?: number;

  /** Bearer token required by GET /metrics. When unset, the endpoint is disabled. */
  @IsOptional()
  @MinLength(16, { message: 'METRICS_TOKEN must be at least 16 characters' })
  METRICS_TOKEN?: string;
}

/**
 * Validates and normalises the raw environment. Used as `ConfigModule.forRoot({ validate })`.
 *
 * @throws Error listing every invalid variable by name. Values are never included in the
 *   message, so secrets cannot leak into startup logs.
 */
export function validateEnv(raw: Record<string, unknown>): EnvironmentVariables {
  const env = plainToInstance(EnvironmentVariables, withoutEmptyStrings(raw));
  // One message per variable: the first failed rule is enough to fix it.
  const errors = validateSync(env, { skipMissingProperties: false, stopAtFirstError: true });
  const problems = [...errors.flatMap(describeError), ...crossFieldProblems(env)];

  if (problems.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`,
    );
  }
  return env;
}

function crossFieldProblems(env: EnvironmentVariables): string[] {
  const problems: string[] = [];
  if (env.NODE_ENV === 'production' && env.LOG_FORMAT === 'pretty') {
    // pino-pretty is a devDependency and human-readable logs defeat log aggregation.
    problems.push('LOG_FORMAT=pretty is not allowed when NODE_ENV=production');
  }
  if (env.NODE_ENV === 'production' && env.MAIL_TRANSPORT === 'memory') {
    problems.push('MAIL_TRANSPORT=memory is for tests only and is not allowed in production');
  }
  if (env.MAIL_TRANSPORT === 'smtp' && env.SMTP_URL === undefined) {
    problems.push('SMTP_URL is required when MAIL_TRANSPORT=smtp');
  }
  if (env.CAPTCHA_PROVIDER !== 'none' && env.CAPTCHA_SECRET === undefined) {
    problems.push('CAPTCHA_SECRET is required when CAPTCHA_PROVIDER is set');
  }
  if (env.STORAGE_DRIVER === 's3' && env.S3_BUCKET === undefined) {
    problems.push('S3_BUCKET is required when STORAGE_DRIVER=s3');
  }
  if ((env.S3_ACCESS_KEY_ID === undefined) !== (env.S3_SECRET_ACCESS_KEY === undefined)) {
    problems.push('S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together');
  }
  if (env.NODE_ENV === 'production' && env.PUSH_TRANSPORT === 'memory') {
    problems.push('PUSH_TRANSPORT=memory is for tests only and is not allowed in production');
  }
  if (env.PUSH_TRANSPORT === 'fcm') {
    if (env.FCM_SERVICE_ACCOUNT === undefined) {
      problems.push('FCM_SERVICE_ACCOUNT is required when PUSH_TRANSPORT=fcm');
    } else if (parseServiceAccount(env.FCM_SERVICE_ACCOUNT) === undefined) {
      problems.push(
        'FCM_SERVICE_ACCOUNT must be a service account JSON key (raw or base64) with project_id, client_email and private_key',
      );
    }
  }
  if (env.SESSION_MAX_AGE_DAYS < env.REFRESH_TOKEN_TTL_DAYS) {
    problems.push('SESSION_MAX_AGE_DAYS must be greater than or equal to REFRESH_TOKEN_TTL_DAYS');
  }
  if (env.TRUST_PROXY === 'invalid') {
    problems.push(
      'TRUST_PROXY must be false, true, loopback, a hop count, or a comma-separated list of IPs/subnets',
    );
  }
  if (env.NODE_ENV === 'production') {
    if (
      EXAMPLE_SECRETS.has(env.JWT_ACCESS_SECRET) ||
      EXAMPLE_SECRETS.has(env.MEDIA_URL_SECRET ?? '')
    ) {
      problems.push(
        'JWT_ACCESS_SECRET / MEDIA_URL_SECRET still hold the example value from .env.example',
      );
    }
    if (env.TRUST_PROXY === true) {
      // Trusting every hop lets any client choose its own IP (X-Forwarded-For), defeating
      // per-IP rate limits and corrupting session records.
      problems.push(
        'TRUST_PROXY=true trusts any client-supplied X-Forwarded-For in production; use the number of proxy hops or their addresses',
      );
    }
  }
  return problems;
}

/**
 * Valid but risky production settings, logged as warnings at startup (they can be intended,
 * e.g. a staging environment, so they do not stop the process).
 */
export function startupWarnings(
  env: Pick<
    EnvironmentVariables,
    | 'NODE_ENV'
    | 'SWAGGER_ENABLED'
    | 'MAIL_TRANSPORT'
    | 'CORS_ORIGINS'
    | 'METRICS_TOKEN'
    | 'PUSH_TRANSPORT'
  >,
): string[] {
  if (env.NODE_ENV !== 'production') return [];
  const warnings: string[] = [];
  if (env.SWAGGER_ENABLED) {
    warnings.push('SWAGGER_ENABLED=true publishes the full API description at /docs');
  }
  if (env.MAIL_TRANSPORT === 'log') {
    warnings.push('MAIL_TRANSPORT=log: no email is sent (verification and password resets fail)');
  }
  if (env.PUSH_TRANSPORT === 'log') {
    warnings.push('PUSH_TRANSPORT=log: no push notification is sent');
  }
  if (env.CORS_ORIGINS.length === 0) {
    warnings.push('CORS_ORIGINS is empty: browsers on other origins cannot use the API');
  }
  if (env.METRICS_TOKEN === undefined) {
    warnings.push('METRICS_TOKEN is not set: GET /metrics is disabled');
  }
  return warnings;
}

/** Values published in .env.example: anyone can read them, so they are never valid secrets. */
const EXAMPLE_SECRETS = new Set(['change-me-to-64-random-bytes-change-me-to-64-random-bytes']);

function describeError(error: ValidationError): string[] {
  const messages = Object.values(error.constraints ?? {});
  return messages.length > 0 ? messages : [`${error.property} is invalid`];
}

/** `KEY=` in a .env file means "not set", so defaults and required-checks apply. */
function withoutEmptyStrings(raw: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== ''));
}

function parseBoolean(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  const normalised = value.trim().toLowerCase();
  if (normalised === 'true' || normalised === '1') return true;
  if (normalised === 'false' || normalised === '0') return false;
  return value; // left as-is so @IsBoolean reports it
}

function parseList(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

const TRUST_PROXY_ADDRESS = /^[0-9a-f.:]+(\/\d{1,3})?$/i;

function parseTrustProxy(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  const normalised = value.trim().toLowerCase();
  if (normalised === 'false' || normalised === '0') return false;
  if (normalised === 'true') return true;
  if (/^\d+$/.test(normalised)) return Number(normalised);
  if (['loopback', 'linklocal', 'uniquelocal'].includes(normalised)) return normalised;
  const parts = parseList(normalised);
  if (
    Array.isArray(parts) &&
    parts.length > 0 &&
    parts.every((p) => TRUST_PROXY_ADDRESS.test(String(p)))
  ) {
    return normalised;
  }
  return 'invalid';
}
