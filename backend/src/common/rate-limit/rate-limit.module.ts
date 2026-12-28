import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../../config/env.validation';
import { RedisModule } from '../../infrastructure/redis/redis.module';
import { RATE_LIMIT_OPTIONS, RateLimitGuard, type RateLimitOptions } from './rate-limit.guard';
import { RateLimiterService } from './rate-limiter.service';

@Module({
  imports: [RedisModule],
  providers: [
    RateLimiterService,
    RateLimitGuard,
    {
      provide: RATE_LIMIT_OPTIONS,
      inject: [ConfigService],
      useFactory: (config: ConfigService<EnvironmentVariables, true>): RateLimitOptions => ({
        enabled: config.get('RATE_LIMIT_ENABLED', { infer: true }),
        scale: config.get('RATE_LIMIT_SCALE', { infer: true }),
      }),
    },
  ],
  exports: [RateLimiterService, RateLimitGuard, RATE_LIMIT_OPTIONS],
})
export class RateLimitModule {}
