import { Injectable, type OnModuleInit } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { JobHandlers } from '../jobs/job-workers.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes authentication records nobody can use any more. Ended sessions stay for 30 days so
 * users can review recent sign-ins; rotated refresh tokens stay a week past their expiry, the
 * window in which their reuse is still detected and reported as theft.
 */
@Injectable()
export class AuthMaintenanceService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly handlers: JobHandlers,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(AuthMaintenanceService.name);
  }

  onModuleInit(): void {
    this.handlers.register('maintenance', 'purge-expired-auth', async () => {
      const removed = await this.purge();
      this.logger.info({ event: 'auth_purge', ...removed }, 'Expired auth records purged');
    });
  }

  async purge(now = new Date()): Promise<{
    refreshTokens: number;
    sessions: number;
    oneTimeTokens: number;
  }> {
    const refreshTokens = await this.prisma.refreshToken.deleteMany({
      where: { expiresAt: { lt: new Date(now.getTime() - 7 * DAY_MS) } },
    });
    const cutoff = new Date(now.getTime() - 30 * DAY_MS);
    const sessions = await this.prisma.session.deleteMany({
      where: { OR: [{ expiresAt: { lt: cutoff } }, { revokedAt: { lt: cutoff } }] },
    });
    const oneTimeTokens = await this.prisma.oneTimeToken.deleteMany({
      where: { expiresAt: { lt: new Date(now.getTime() - DAY_MS) } },
    });
    return {
      refreshTokens: refreshTokens.count,
      sessions: sessions.count,
      oneTimeTokens: oneTimeTokens.count,
    };
  }
}
