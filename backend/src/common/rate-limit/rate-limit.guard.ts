import { createHash } from 'node:crypto';

import {
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import { MetricsService } from '../../observability/metrics.service';
import { AppException, ErrorCode } from '../errors/app.exception';
import { RATE_LIMIT_METADATA, type RateLimitPolicy } from './rate-limit.decorator';
import { RateLimiterService } from './rate-limiter.service';

export interface RateLimitOptions {
  enabled: boolean;
  /** Multiplies each policy's allowance; 1 keeps the configured limits. */
  scale: number;
}

export const RATE_LIMIT_OPTIONS = Symbol('RATE_LIMIT_OPTIONS');

/**
 * Enforces `@RateLimit()` policies on HTTP routes. Subjects are hashed before they become Redis
 * keys, so emails and IPs are not stored in clear text. Registered after the access token guard,
 * so per-user limits can see the authenticated user.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RateLimiterService,
    @Inject(RATE_LIMIT_OPTIONS) private readonly options: RateLimitOptions,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  private scaled(policy: RateLimitPolicy): RateLimitPolicy {
    const scale = this.options.scale ?? 1;
    return scale === 1 ? policy : { ...policy, limit: Math.max(1, Math.round(policy.limit * scale)) };
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.options.enabled || context.getType() !== 'http') {
      return true;
    }
    const policies = this.reflector.getAllAndOverride<RateLimitPolicy[] | undefined>(
      RATE_LIMIT_METADATA,
      [context.getHandler(), context.getClass()],
    );
    if (policies === undefined || policies.length === 0) {
      return true;
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    for (const policy of policies) {
      const subject = policy.key(request);
      if (subject === undefined) continue;
      const decision = await this.limiter.consume(this.scaled(policy), hashSubject(subject));
      if (!decision.allowed) {
        this.metrics?.rateLimited.inc({ rule: policy.name });
        http.getResponse<Response>().setHeader('Retry-After', String(decision.retryAfterSeconds));
        throw new AppException(
          HttpStatus.TOO_MANY_REQUESTS,
          ErrorCode.TOO_MANY_REQUESTS,
          'Too many requests. Try again later.',
        );
      }
    }
    return true;
  }
}

/** Subjects (emails, IPs, user ids) never appear in Redis keys in clear text. */
export function hashSubject(subject: string): string {
  return createHash('sha256').update(subject).digest('base64url').slice(0, 32);
}
