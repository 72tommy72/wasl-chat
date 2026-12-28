import { SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

import type { RateLimitRule } from './rate-limiter.service';

/** Extracts the subject a limit applies to (IP, user id, email, …); undefined skips the rule. */
export type RateLimitKey = (request: Request) => string | undefined;

export interface RateLimitPolicy extends RateLimitRule {
  key: RateLimitKey;
}

export const RATE_LIMIT_METADATA = 'rateLimitPolicies';

/** Window lengths, in seconds. */
export const MINUTE = 60;
export const HOUR = 60 * MINUTE;

/** Applies one or more rate limits to a route; all must pass. */
export const RateLimit = (...policies: RateLimitPolicy[]): MethodDecorator & ClassDecorator =>
  SetMetadata(RATE_LIMIT_METADATA, policies);

/** Client IP as resolved by Express (honours TRUST_PROXY). */
export const byIp: RateLimitKey = (request) => request.ip ?? request.socket.remoteAddress;

/** Authenticated user id (set by the access token guard). */
export const byUser: RateLimitKey = (request) =>
  'user' in request &&
  typeof request.user === 'object' &&
  request.user !== null &&
  'id' in request.user &&
  typeof request.user.id === 'string'
    ? request.user.id
    : undefined;

/**
 * A string field of the JSON body, normalised (trimmed, lower-cased). Guards run before
 * validation, so the body is untrusted here: non-strings are ignored.
 */
export const byBodyField =
  (field: string): RateLimitKey =>
  (request) => {
    const body: unknown = request.body;
    if (typeof body !== 'object' || body === null || !(field in body)) return undefined;
    const value = (body as Record<string, unknown>)[field];
    return typeof value === 'string' && value.trim() !== ''
      ? value.trim().toLowerCase()
      : undefined;
  };
