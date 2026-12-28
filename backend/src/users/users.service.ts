import { randomBytes } from 'node:crypto';

import { HttpStatus, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { PasswordService } from '../auth/password.service';
import { SessionService } from '../auth/session.service';
import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  isTimeIdCursor,
  toPage,
  type Page,
} from '../common/pagination/cursor';
import type { User } from '../generated/prisma/client';
import { uniqueViolation } from '../infrastructure/prisma/prisma-errors';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { BlocksService } from './blocks.service';
import { ContactsService } from './contacts.service';
import {
  ADMIN_USER_SELECT,
  PUBLIC_USER_SELECT,
  toAdminUserDto,
  toPublicUserDto,
  type AdminUserDto,
  type PublicUserDto,
} from './dto/user.dto';
import type { UpdateProfileDto } from './dto/update-profile.dto';

export interface BlockedUserDto extends PublicUserDto {
  blockedAt: Date;
}

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly blocks: BlocksService,
    private readonly contacts: ContactsService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly events: DomainEvents,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(UsersService.name);
  }

  async getMe(userId: string): Promise<User> {
    return this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  }

  async updateMe(userId: string, dto: UpdateProfileDto): Promise<User> {
    try {
      const user = await this.prisma.user.update({
        where: { id: userId },
        data: {
          ...(dto.username === undefined ? {} : { username: dto.username }),
          ...(dto.displayName === undefined ? {} : { displayName: dto.displayName }),
          ...(dto.bio === undefined ? {} : { bio: dto.bio === '' ? null : dto.bio }),
          ...(dto.readReceipts === undefined ? {} : { readReceipts: dto.readReceipts }),
        },
      });
      this.events.publish('user.profile-updated', { userId });
      return user;
    } catch (error: unknown) {
      if (uniqueViolation(error) === 'users_username_key') {
        throw new AppException(
          HttpStatus.CONFLICT,
          ErrorCode.USERNAME_TAKEN,
          'Username is already taken',
        );
      }
      throw error;
    }
  }

  /**
   * Public profile. Deactivated users stay resolvable (old messages still reference them) and are
   * rendered as "Deleted account". Last seen is shown to contacts only (a shared conversation
   * and no block either way).
   */
  async getPublic(viewerId: string, targetId: string): Promise<PublicUserDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: targetId },
      select: PUBLIC_USER_SELECT,
    });
    if (user === null) throw userNotFound();
    const hideLastSeen = !(await this.contacts.isContact(viewerId, targetId));
    return toPublicUserDto(user, { hideLastSeen });
  }

  async getByUsername(viewerId: string, username: string): Promise<PublicUserDto> {
    const user = await this.prisma.user.findUnique({
      where: { username: username.toLowerCase() },
      select: { id: true },
    });
    if (user === null) throw userNotFound();
    return this.getPublic(viewerId, user.id);
  }

  async listBlocks(
    userId: string,
    cursor: string | undefined,
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<Page<BlockedUserDto>> {
    const after = cursor === undefined ? undefined : decodeCursor(cursor, isTimeIdCursor);
    const rows = await this.prisma.userBlock.findMany({
      where: {
        blockerId: userId,
        ...(after === undefined
          ? {}
          : {
              OR: [
                { createdAt: { lt: new Date(after.t) } },
                { createdAt: new Date(after.t), blockedId: { lt: after.i } },
              ],
            }),
      },
      orderBy: [{ createdAt: 'desc' }, { blockedId: 'desc' }],
      take: limit + 1,
      include: { blocked: { select: PUBLIC_USER_SELECT } },
    });
    return toPage(
      rows,
      limit,
      (row) =>
        Object.assign(toPublicUserDto(row.blocked, { hideLastSeen: true }), {
          blockedAt: row.createdAt,
        }),
      (row) => ({ t: row.createdAt.toISOString(), i: row.blockedId }),
    );
  }

  /**
   * Self-service account deletion: the account is deactivated and anonymised (GDPR-style erasure
   * of profile data), every session ends, and messages remain attributed to "Deleted account".
   * The email and username are released for reuse.
   */
  async deactivate(userId: string, password: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await this.passwords.verify(password, user.passwordHash))) {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.INVALID_CREDENTIALS,
        'Password is incorrect',
      );
    }
    const tombstone = randomBytes(8).toString('hex');
    const avatarKey = user.avatarKey;
    const revoked = await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          status: 'DEACTIVATED',
          email: `deleted+${tombstone}@deleted.invalid`,
          username: `deleted_${tombstone}`,
          displayName: 'Deleted account',
          bio: null,
          avatarKey: null,
          // Unusable: no password hashes to this random string.
          passwordHash: `!deactivated:${randomBytes(16).toString('hex')}`,
        },
      });
      await tx.userBlock.deleteMany({
        where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      });
      // Scheduled drafts are personal data and must never go out under a deleted account. (A
      // row being sent right now is left to finish; it passed the active-sender check.)
      await tx.scheduledMessage.deleteMany({
        where: { senderId: userId, status: { not: 'SENDING' } },
      });
      return this.sessions.revokeAllForUser(userId, 'ACCOUNT_DEACTIVATED', { tx });
    });
    await this.sessions.announceRevoked(userId, revoked, 'ACCOUNT_DEACTIVATED');
    // Erasure includes the avatar file, not just the reference to it.
    if (avatarKey !== null) this.events.publish('storage.orphaned', { keys: [avatarKey] });
    this.events.publish('user.status-changed', { userId, status: 'DEACTIVATED' });
    this.logger.info({ event: 'account_deactivated', userId }, 'Account deactivated');
  }

  /** Admin: accounts, newest first, optionally filtered by status and a text match. */
  async listForAdmin(
    query: { q?: string; status?: User['status']; cursor?: string; limit?: number },
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<Page<AdminUserDto>> {
    const after =
      query.cursor === undefined ? undefined : decodeCursor(query.cursor, isTimeIdCursor);
    const text = query.q?.trim().replace(/^@/, '') ?? '';
    const rows = await this.prisma.user.findMany({
      where: {
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(text === ''
          ? {}
          : {
              OR: [
                { email: { contains: text, mode: 'insensitive' } },
                { username: { contains: text, mode: 'insensitive' } },
                { displayName: { contains: text, mode: 'insensitive' } },
              ],
            }),
        ...(after === undefined
          ? {}
          : {
              AND: [
                {
                  OR: [
                    { createdAt: { lt: new Date(after.t) } },
                    { createdAt: new Date(after.t), id: { lt: after.i } },
                  ],
                },
              ],
            }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: ADMIN_USER_SELECT,
    });
    return toPage(rows, limit, toAdminUserDto, (row) => ({
      t: row.createdAt.toISOString(),
      i: row.id,
    }));
  }

  /** Admin: suspend or reactivate. Suspension ends every session immediately. */
  async setStatus(
    adminId: string,
    userId: string,
    status: 'ACTIVE' | 'SUSPENDED',
    reason?: string,
  ): Promise<User> {
    if (adminId === userId) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.FORBIDDEN,
        'You cannot change your own status',
      );
    }
    const current = await this.prisma.user.findUnique({ where: { id: userId } });
    if (current === null) throw userNotFound();
    if (current.status === 'DEACTIVATED') {
      throw new AppException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Deactivated accounts cannot be changed',
      );
    }
    const user = await this.prisma.user.update({ where: { id: userId }, data: { status } });
    if (status === 'SUSPENDED') {
      await this.sessions.revokeAllForUser(userId, 'ACCOUNT_SUSPENDED');
    }
    if (current.status !== status) {
      this.events.publish('user.status-changed', { userId, status });
      this.logger.info(
        { event: 'user_status_changed', adminId, userId, status, reason },
        'User status changed',
      );
    }
    return user;
  }
}

function userNotFound(): AppException {
  return new AppException(HttpStatus.NOT_FOUND, ErrorCode.USER_NOT_FOUND, 'User not found');
}
