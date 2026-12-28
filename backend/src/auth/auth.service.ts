import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import {
  hashSubject,
  RATE_LIMIT_OPTIONS,
  type RateLimitOptions,
} from '../common/rate-limit/rate-limit.guard';
import { RateLimiterService, type RateLimitRule } from '../common/rate-limit/rate-limiter.service';
import type { EnvironmentVariables } from '../config/env.validation';
import type { User } from '../generated/prisma/client';
import { uniqueViolation } from '../infrastructure/prisma/prisma-errors';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MetricsService } from '../observability/metrics.service';
import { accountExistsEmail, passwordResetEmail, verificationEmail } from '../mail/mail.templates';
import { MailQueue } from '../mail/mail.queue';
import type { ClientContext, TokenPair } from './auth.types';
import { CAPTCHA, type Captcha } from './captcha.verifier';
import type { ChangePasswordDto, LoginDto, RegisterDto, ResetPasswordDto } from './dto/auth.dto';
import { OneTimeTokenService } from './one-time-token.service';
import { PasswordService } from './password.service';
import { SessionService } from './session.service';

export interface LoginResult {
  user: User;
  tokens: TokenPair;
}

/**
 * Account lifecycle and authentication flows.
 *
 * Anti-enumeration rules (the API must not reveal whether an email is registered):
 * - register, resend-verification and forgot-password always answer 202 with the same body.
 *   Register checks the (public) username before it looks at the email, so a taken username
 *   answers the same whether or not the email exists. Anything that depends on the account
 *   existing — token rows, emails — happens after the response, so timing is equal too;
 * - login answers INVALID_CREDENTIALS for unknown emails, wrong passwords and deactivated
 *   accounts alike, after a dummy hash comparison. Account state (unverified, suspended) is only
 *   revealed to someone who presented the correct password.
 */
@Injectable()
export class AuthService {
  private readonly webAppUrl: string;
  private readonly captchaAfterFailures: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly oneTimeTokens: OneTimeTokenService,
    private readonly mailQueue: MailQueue,
    private readonly limiter: RateLimiterService,
    @Inject(RATE_LIMIT_OPTIONS) private readonly rateLimit: RateLimitOptions,
    @Inject(CAPTCHA) private readonly captcha: Captcha,
    private readonly logger: PinoLogger,
    config: ConfigService<EnvironmentVariables, true>,
    @Optional() private readonly metrics?: MetricsService,
  ) {
    this.logger.setContext(AuthService.name);
    this.webAppUrl = config.get('WEB_APP_URL', { infer: true }).replace(/\/+$/, '');
    this.captchaAfterFailures = config.get('CAPTCHA_AFTER_FAILURES', { infer: true });
  }

  async register(dto: RegisterDto): Promise<void> {
    // Usernames are public (searchable, shown in chats): checking them first leaks nothing, and
    // the answer can no longer depend on whether the email is registered.
    const usernameTaken = await this.prisma.user.findUnique({
      where: { username: dto.username },
      select: { id: true },
    });
    if (usernameTaken !== null) throw usernameTakenError();
    // Hash whether or not the email is taken: equal work on both paths.
    const passwordHash = await this.passwords.hash(dto.password);
    let user: User;
    try {
      user = await this.prisma.user.create({
        data: {
          email: dto.email,
          username: dto.username,
          displayName: dto.displayName,
          passwordHash,
        },
      });
    } catch (error: unknown) {
      const constraint = uniqueViolation(error);
      // Taken by a concurrent registration between the check and the insert.
      if (constraint === 'users_username_key') throw usernameTakenError();
      if (constraint === 'users_email_key') {
        this.inBackground('account-exists email', () => this.sendAccountExistsEmail(dto.email));
        return;
      }
      throw error;
    }
    this.inBackground('verification email', () => this.sendVerificationEmail(user));
  }

  async resendVerification(email: string): Promise<void> {
    this.inBackground('resend verification', async () => {
      const user = await this.prisma.user.findUnique({ where: { email } });
      if (user?.status !== 'ACTIVE' || user.emailVerifiedAt !== null) return;
      await this.sendVerificationEmail(user);
    });
    return Promise.resolve();
  }

  async verifyEmail(token: string): Promise<void> {
    const verified = await this.prisma.$transaction(async (tx) => {
      const userId = await this.oneTimeTokens.consume(token, 'EMAIL_VERIFICATION', tx);
      if (userId === null) return false;
      await tx.user.updateMany({
        where: { id: userId, emailVerifiedAt: null },
        data: { emailVerifiedAt: new Date() },
      });
      return true;
    });
    if (!verified) throw invalidToken();
  }

  /**
   * Brute-force protection counts **failed** attempts only, so a correct password is never
   * refused because someone else hammered the account:
   * - per (email, IP): 10 failures per 15 minutes — stops one attacker;
   * - per email: with a CAPTCHA provider configured, after CAPTCHA_AFTER_FAILURES failures in an
   *   hour every attempt for that email needs a solved CAPTCHA (`captchaToken`); a distributed
   *   attack then pays for each guess, and the owner can still sign in. Without one, 100
   *   failures per hour lock the email for the rest of the hour, the accepted cost of capping
   *   distributed guessing.
   */
  async login(dto: LoginDto, context: ClientContext): Promise<LoginResult> {
    try {
      const result = await this.authenticate(dto, context);
      this.metrics?.logins.inc({ outcome: 'success' });
      return result;
    } catch (error: unknown) {
      this.metrics?.logins.inc({ outcome: loginOutcome(error) });
      throw error;
    }
  }

  private async authenticate(dto: LoginDto, context: ClientContext): Promise<LoginResult> {
    const subjects = this.loginSubjects(dto.email, context.ipAddress);
    await this.assertLoginAllowed(subjects, dto.captchaToken, context.ipAddress);

    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (user === null || user.status === 'DEACTIVATED') {
      await this.passwords.verifyAgainstDummy(dto.password);
      await this.countLoginFailure(subjects);
      throw invalidCredentials();
    }
    if (!(await this.passwords.verify(dto.password, user.passwordHash))) {
      await this.countLoginFailure(subjects);
      this.logger.info({ event: 'login_failed', userId: user.id }, 'Login failed: wrong password');
      throw invalidCredentials();
    }
    if (user.status === 'SUSPENDED') {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.ACCOUNT_SUSPENDED,
        'This account is suspended',
      );
    }
    if (user.emailVerifiedAt === null) {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.EMAIL_NOT_VERIFIED,
        'Confirm your email address before signing in',
      );
    }
    if (this.passwords.needsRehash(user.passwordHash)) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: await this.passwords.hash(dto.password) },
      });
    }

    const { tokens } = await this.sessions.createSession(user, {
      ...context,
      deviceName: dto.deviceName,
    });
    this.logger.info({ event: 'login', userId: user.id }, 'User signed in');
    return { user, tokens };
  }

  async refresh(refreshToken: string, context: ClientContext): Promise<TokenPair> {
    const { tokens } = await this.sessions.rotate(refreshToken, context);
    return tokens;
  }

  async logout(sessionId: string): Promise<void> {
    await this.sessions.revoke(sessionId, 'LOGOUT');
  }

  async logoutAll(userId: string): Promise<void> {
    await this.sessions.revokeAllForUser(userId, 'LOGOUT_ALL');
  }

  /** Keeps the current session; every other device is signed out. */
  async changePassword(userId: string, sessionId: string, dto: ChangePasswordDto): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await this.passwords.verify(dto.currentPassword, user.passwordHash))) {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.INVALID_CREDENTIALS,
        'Current password is incorrect',
      );
    }
    if (dto.currentPassword === dto.newPassword) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.PASSWORD_UNCHANGED,
        'The new password must be different from the current one',
      );
    }
    const passwordHash = await this.passwords.hash(dto.newPassword);
    const revoked = await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      return this.sessions.revokeAllForUser(userId, 'PASSWORD_CHANGED', {
        exceptSessionId: sessionId,
        tx,
      });
    });
    await this.sessions.announceRevoked(userId, revoked, 'PASSWORD_CHANGED');
    this.logger.info(
      { event: 'password_changed', userId, revokedSessions: revoked.length },
      'Password changed',
    );
  }

  async forgotPassword(email: string): Promise<void> {
    this.inBackground('password reset email', async () => {
      const user = await this.prisma.user.findUnique({ where: { email } });
      if (user?.status !== 'ACTIVE') return;
      const token = await this.oneTimeTokens.issue(user.id, 'PASSWORD_RESET');
      const link = `${this.webAppUrl}/reset-password?token=${encodeURIComponent(token)}`;
      this.mailQueue.enqueue(passwordResetEmail(user.email, user.displayName, link));
    });
    return Promise.resolve();
  }

  /** Resetting proves control of the inbox: it also verifies the email. All sessions end. */
  async resetPassword(dto: ResetPasswordDto): Promise<void> {
    const passwordHash = await this.passwords.hash(dto.newPassword);
    const result = await this.prisma.$transaction(async (tx) => {
      const userId = await this.oneTimeTokens.consume(dto.token, 'PASSWORD_RESET', tx);
      if (userId === null) return null;
      const user = await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      if (user.emailVerifiedAt === null) {
        await tx.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
      }
      const revoked = await this.sessions.revokeAllForUser(userId, 'PASSWORD_RESET', { tx });
      return { userId, revoked };
    });
    if (result === null) throw invalidToken();
    await this.sessions.announceRevoked(result.userId, result.revoked, 'PASSWORD_RESET');
    this.logger.info({ event: 'password_reset', userId: result.userId }, 'Password reset');
  }

  /** At most one "someone tried to register with your address" email per address per hour. */
  private async sendAccountExistsEmail(email: string): Promise<void> {
    if (this.rateLimit.enabled) {
      const decision = await this.limiter.consume(ACCOUNT_EXISTS_EMAIL_RULE, hashSubject(email));
      if (!decision.allowed) return;
    }
    this.mailQueue.enqueue(accountExistsEmail(email, `${this.webAppUrl}/forgot-password`));
  }

  private loginSubjects(email: string, ip: string | undefined): { email: string; emailIp: string } {
    return { email: hashSubject(email), emailIp: hashSubject(`${email}|${ip ?? 'unknown'}`) };
  }

  private async assertLoginAllowed(
    subjects: { email: string; emailIp: string },
    captchaToken: string | undefined,
    ip: string | undefined,
  ): Promise<void> {
    if (!this.rateLimit.enabled) return;
    const [perIp, perEmail] = await Promise.all([
      this.limiter.peek(this.scaled(LOGIN_FAILURES_PER_EMAIL_IP), subjects.emailIp),
      this.limiter.peek(this.scaled(LOGIN_FAILURES_PER_EMAIL), subjects.email),
    ]);
    if (!perIp.allowed) throw this.tooManyFailures(LOGIN_FAILURES_PER_EMAIL_IP);

    const failures = this.scaled(LOGIN_FAILURES_PER_EMAIL).limit - perEmail.remaining;
    if (this.captcha.enabled && failures >= this.captchaAfterFailures) {
      if (captchaToken === undefined) {
        throw new AppException(
          HttpStatus.FORBIDDEN,
          ErrorCode.CAPTCHA_REQUIRED,
          'Solve the CAPTCHA to continue signing in',
          [
            {
              field: 'captchaToken',
              rule: this.captcha.provider,
              message: 'CAPTCHA token required',
            },
          ],
        );
      }
      const result = await this.captcha.verify(captchaToken, ip);
      if (result === 'valid') return; // a solved CAPTCHA lifts the per-email lock
      if (result === 'invalid') {
        throw new AppException(
          HttpStatus.FORBIDDEN,
          ErrorCode.CAPTCHA_INVALID,
          'The CAPTCHA was not solved or has expired; try again',
          [
            {
              field: 'captchaToken',
              rule: this.captcha.provider,
              message: 'CAPTCHA token rejected',
            },
          ],
        );
      }
      // Provider unreachable: the plain per-email limit below still protects the account.
    }
    if (!perEmail.allowed) throw this.tooManyFailures(this.scaled(LOGIN_FAILURES_PER_EMAIL));
  }

  /** RATE_LIMIT_SCALE widens every window for local demos; production keeps 1. */
  private scaled(rule: RateLimitRule): RateLimitRule {
    const scale = this.rateLimit.scale ?? 1;
    return scale === 1 ? rule : { ...rule, limit: Math.max(1, Math.round(rule.limit * scale)) };
  }

  private tooManyFailures(rule: RateLimitRule): AppException {
    this.metrics?.rateLimited.inc({ rule: rule.name });
    return new AppException(
      HttpStatus.TOO_MANY_REQUESTS,
      ErrorCode.TOO_MANY_REQUESTS,
      'Too many failed sign-in attempts. Try again later.',
    );
  }

  private async countLoginFailure(subjects: { email: string; emailIp: string }): Promise<void> {
    if (!this.rateLimit.enabled) return;
    await Promise.all([
      this.limiter.consume(this.scaled(LOGIN_FAILURES_PER_EMAIL_IP), subjects.emailIp),
      this.limiter.consume(this.scaled(LOGIN_FAILURES_PER_EMAIL), subjects.email),
    ]);
  }

  /** Work whose duration must not show in the response time (it depends on the account). */
  private inBackground(what: string, work: () => Promise<void>): void {
    setImmediate(() => {
      work().catch((error: unknown) => {
        this.logger.error({ err: error, task: what }, 'Background auth task failed');
      });
    });
  }

  private async sendVerificationEmail(user: User): Promise<void> {
    const token = await this.oneTimeTokens.issue(user.id, 'EMAIL_VERIFICATION');
    const link = `${this.webAppUrl}/verify-email?token=${encodeURIComponent(token)}`;
    this.mailQueue.enqueue(verificationEmail(user.email, user.displayName, link));
  }
}

const LOGIN_FAILURES_PER_EMAIL_IP: RateLimitRule = {
  name: 'auth:login-failures:email-ip',
  limit: 10,
  windowSeconds: 15 * 60,
};
const LOGIN_FAILURES_PER_EMAIL: RateLimitRule = {
  name: 'auth:login-failures:email',
  limit: 100,
  windowSeconds: 60 * 60,
};
const ACCOUNT_EXISTS_EMAIL_RULE: RateLimitRule = {
  name: 'mail:account-exists',
  limit: 1,
  windowSeconds: 60 * 60,
};

/** Bounded label values for chat_auth_logins_total. */
function loginOutcome(error: unknown): string {
  if (!(error instanceof AppException)) return 'error';
  switch (error.code) {
    case ErrorCode.INVALID_CREDENTIALS:
      return 'invalid_credentials';
    case ErrorCode.TOO_MANY_REQUESTS:
      return 'rate_limited';
    case ErrorCode.CAPTCHA_REQUIRED:
    case ErrorCode.CAPTCHA_INVALID:
      return 'captcha_required';
    case ErrorCode.ACCOUNT_SUSPENDED:
      return 'suspended';
    case ErrorCode.EMAIL_NOT_VERIFIED:
      return 'unverified';
    default:
      return 'error';
  }
}

function usernameTakenError(): AppException {
  return new AppException(
    HttpStatus.CONFLICT,
    ErrorCode.USERNAME_TAKEN,
    'Username is already taken',
  );
}

function invalidCredentials(): AppException {
  return new AppException(
    HttpStatus.UNAUTHORIZED,
    ErrorCode.INVALID_CREDENTIALS,
    'Invalid email or password',
  );
}

function invalidToken(): AppException {
  return new AppException(
    HttpStatus.BAD_REQUEST,
    ErrorCode.INVALID_TOKEN,
    'The link is invalid or has expired',
  );
}
