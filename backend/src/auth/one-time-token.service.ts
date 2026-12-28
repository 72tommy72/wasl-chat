import { Injectable } from '@nestjs/common';

import type { OneTimeTokenPurpose, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { TokenService } from './token.service';

export const ONE_TIME_TOKEN_TTL_MINUTES: Record<OneTimeTokenPurpose, number> = {
  EMAIL_VERIFICATION: 24 * 60,
  PASSWORD_RESET: 30,
};

/** Single-use, hashed, expiring tokens for email verification and password reset. */
@Injectable()
export class OneTimeTokenService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
  ) {}

  /** Issues a fresh token and invalidates earlier unused ones for the same purpose. */
  async issue(userId: string, purpose: OneTimeTokenPurpose): Promise<string> {
    const { token, hash } = this.tokens.generateOpaqueToken();
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.oneTimeToken.updateMany({
        where: { userId, purpose, usedAt: null },
        data: { usedAt: now },
      }),
      this.prisma.oneTimeToken.create({
        data: {
          userId,
          purpose,
          tokenHash: hash,
          expiresAt: new Date(now.getTime() + ONE_TIME_TOKEN_TTL_MINUTES[purpose] * 60_000),
        },
      }),
    ]);
    return token;
  }

  /**
   * Atomically marks the token used and returns its user, or null if it is unknown, expired,
   * already used, or for another purpose. Two concurrent uses: only one succeeds.
   */
  async consume(
    rawToken: string,
    purpose: OneTimeTokenPurpose,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<string | null> {
    const now = new Date();
    const [consumed] = await tx.oneTimeToken.updateManyAndReturn({
      where: {
        tokenHash: this.tokens.hashOpaqueToken(rawToken),
        purpose,
        usedAt: null,
        expiresAt: { gt: now },
      },
      data: { usedAt: now },
      select: { userId: true },
    });
    return consumed?.userId ?? null;
  }
}
