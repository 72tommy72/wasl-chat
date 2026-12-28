import { createHmac, timingSafeEqual } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../config/env.validation';

const HOUR_MS = 60 * 60 * 1000;
/** Links stay valid for 1–2 hours; expiry is rounded up to the hour so URLs (and caches) are stable. */
const MIN_LIFETIME_MS = HOUR_MS;
const BUCKET_MS = HOUR_MS;
const MAX_LIFETIME_MS = MIN_LIFETIME_MS + BUCKET_MS;

/**
 * Short-lived signed URLs for attachment downloads (like S3 pre-signed URLs).
 *
 * Browsers cannot attach an Authorization header to `<img src>` or a download link, so the API
 * hands out URLs that carry their own proof: an HMAC over the path and an expiry. A URL is
 * issued only in responses the caller was authorized to see, so holding it is the permission.
 */
@Injectable()
export class MediaUrlSigner {
  private readonly key: Buffer;

  constructor(config: ConfigService<EnvironmentVariables, true>) {
    const explicit = config.get('MEDIA_URL_SECRET', { infer: true });
    this.key =
      explicit === undefined
        ? createHmac('sha256', config.get('JWT_ACCESS_SECRET', { infer: true }))
            .update('media-url-signing-v1')
            .digest()
        : Buffer.from(explicit, 'utf8');
  }

  sign(path: string, now = Date.now()): string {
    const expires = Math.ceil((now + MIN_LIFETIME_MS) / BUCKET_MS) * (BUCKET_MS / 1000);
    return `${path}?exp=${String(expires)}&sig=${this.signature(path, expires)}`;
  }

  verify(path: string, exp: unknown, sig: unknown, now = Date.now()): boolean {
    if (typeof exp !== 'string' || typeof sig !== 'string' || !/^\d{1,12}$/.test(exp)) {
      return false;
    }
    const expiresMs = Number(exp) * 1000;
    if (expiresMs <= now || expiresMs - now > MAX_LIFETIME_MS) return false;
    const expected = Buffer.from(this.signature(path, Number(exp)));
    const given = Buffer.from(sig);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private signature(path: string, expires: number): string {
    return createHmac('sha256', this.key)
      .update(`${path}\n${String(expires)}`)
      .digest('base64url');
  }
}
