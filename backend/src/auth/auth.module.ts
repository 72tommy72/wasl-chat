import { createSecretKey } from 'node:crypto';

import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PinoLogger } from 'nestjs-pino';

import { RateLimitModule } from '../common/rate-limit/rate-limit.module';
import type { EnvironmentVariables } from '../config/env.validation';
import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { RedisModule } from '../infrastructure/redis/redis.module';
import { MailModule } from '../mail/mail.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { CAPTCHA, CaptchaVerifier, NoCaptcha, type Captcha } from './captcha.verifier';
import { AccessTokenGuard } from './guards/access-token.guard';
import { OneTimeTokenService } from './one-time-token.service';
import { PasswordService } from './password.service';
import { SessionCache } from './session.cache';
import { SessionService } from './session.service';
import { AuthMaintenanceService } from './auth-maintenance.service';
import { TokenService } from './token.service';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    RateLimitModule,
    MailModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<EnvironmentVariables, true>) => ({
        // A KeyObject, not the string: jsonwebtoken otherwise tries createPublicKey() on every
        // verify, which throws for a shared secret before it falls back to createSecretKey()
        // (2-3 % of API CPU under load, docs/load-testing.md).
        secret: createSecretKey(Buffer.from(config.get('JWT_ACCESS_SECRET', { infer: true }))),
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    {
      provide: CAPTCHA,
      inject: [ConfigService, PinoLogger],
      useFactory: (
        config: ConfigService<EnvironmentVariables, true>,
        logger: PinoLogger,
      ): Captcha => {
        logger.setContext('Captcha');
        const provider = config.get('CAPTCHA_PROVIDER', { infer: true });
        // The secret is present whenever a provider is set (env validation).
        const secret = config.get('CAPTCHA_SECRET', { infer: true }) ?? '';
        return provider === 'none'
          ? new NoCaptcha()
          : new CaptchaVerifier(provider, secret, logger);
      },
    },
    AuthService,
    PasswordService,
    TokenService,
    SessionService,
    AuthMaintenanceService,
    SessionCache,
    OneTimeTokenService,
    AccessTokenGuard,
  ],
  exports: [AccessTokenGuard, TokenService, SessionService, PasswordService],
})
export class AuthModule {}
