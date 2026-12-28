import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import type { Request, Response } from 'express';

import { AppException } from '../errors/app.exception';
import {
  byBodyField,
  byIp,
  RATE_LIMIT_METADATA,
  type RateLimitPolicy,
} from './rate-limit.decorator';
import { RateLimitGuard } from './rate-limit.guard';
import type { RateLimitDecision, RateLimiterService } from './rate-limiter.service';

function setup(options: {
  enabled?: boolean;
  policies?: RateLimitPolicy[];
  decision?: RateLimitDecision;
}) {
  const consume = jest.fn<Promise<RateLimitDecision>, [unknown, string]>(() =>
    Promise.resolve(options.decision ?? { allowed: true, remaining: 1, retryAfterSeconds: 0 }),
  );
  const reflector = new Reflector();
  jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(options.policies);
  const guard = new RateLimitGuard(reflector, { consume } as unknown as RateLimiterService, {
    enabled: options.enabled ?? true,
    scale: 1,
  });
  const setHeader = jest.fn();
  const request = { ip: '203.0.113.7', body: { email: '  Mo@Example.com ' } } as unknown as Request;
  const response = { setHeader } as unknown as Response;
  const context = new ExecutionContextHost([request, response]);
  context.setType('http');
  return { guard, consume, setHeader, context };
}

describe('RateLimitGuard', () => {
  const emailPolicy: RateLimitPolicy = {
    name: 'login:email',
    limit: 5,
    windowSeconds: 60,
    key: byBodyField('email'),
  };
  const loginPolicies: RateLimitPolicy[] = [
    { name: 'login:ip', limit: 5, windowSeconds: 60, key: byIp },
    emailPolicy,
  ];

  it('passes routes without policies', async () => {
    const { guard, consume, context } = setup({ policies: undefined });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(consume).not.toHaveBeenCalled();
  });

  it('does nothing when disabled', async () => {
    const { guard, consume, context } = setup({ enabled: false, policies: loginPolicies });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(consume).not.toHaveBeenCalled();
  });

  it('checks every policy with a hashed subject (no raw IP or email in Redis keys)', async () => {
    const { guard, consume, context } = setup({ policies: loginPolicies });

    await guard.canActivate(context);

    expect(consume).toHaveBeenCalledTimes(2);
    for (const [, subject] of consume.mock.calls) {
      expect(subject).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(subject).not.toContain('203.0.113.7');
      expect(subject).not.toContain('example.com');
    }
  });

  it('normalises body fields so case and spacing cannot bypass the limit', async () => {
    const a = setup({ policies: [emailPolicy] });
    await a.guard.canActivate(a.context);
    const b = setup({ policies: [emailPolicy] });
    (b.context.getArgByIndex<Request>(0).body as { email: string }).email = 'mo@example.com';
    await b.guard.canActivate(b.context);

    expect(a.consume.mock.calls[0]?.[1]).toBe(b.consume.mock.calls[0]?.[1]);
  });

  it('rejects with 429 and Retry-After when a limit is exceeded', async () => {
    const { guard, setHeader, context } = setup({
      policies: loginPolicies,
      decision: { allowed: false, remaining: 0, retryAfterSeconds: 42 },
    });

    const error: unknown = await guard.canActivate(context).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).getStatus()).toBe(429);
    expect((error as AppException).code).toBe('TOO_MANY_REQUESTS');
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '42');
  });

  it('skips a policy whose subject is missing (e.g. no email in the body)', async () => {
    const { guard, consume, context } = setup({ policies: [emailPolicy] });
    (context.getArgByIndex<Request>(0) as { body: unknown }).body = { email: 42 };

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(consume).not.toHaveBeenCalled();
  });

  it('exposes the metadata key used by @RateLimit()', () => {
    expect(RATE_LIMIT_METADATA).toBe('rateLimitPolicies');
  });
});
