import { HttpStatus, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  isTimeIdCursor,
  toPage,
  type Page,
} from '../common/pagination/cursor';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import type { Prisma, ReportCategory, ReportStatus } from '../generated/prisma/client';
import { uniqueViolation } from '../infrastructure/prisma/prisma-errors';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MessagesService } from '../messages/messages.service';
import { BlocksService } from '../users/blocks.service';
import { PUBLIC_USER_SELECT, toPublicUserDto } from '../users/dto/user.dto';
import { UsersService } from '../users/users.service';
import type { ReportDto, ReportReceiptDto, ResolveReportDto } from './dto/report.dto';

export interface ReportInput {
  messageId?: string | undefined;
  conversationId?: string | undefined;
  userId?: string | undefined;
  category: ReportCategory;
  details?: string | undefined;
  block?: boolean | undefined;
}

interface ReportTarget {
  targetUserId: string | null;
  messageId: string | null;
  conversationId: string | null;
  messageContent: string | null;
}

const REPORT_SELECT = {
  id: true,
  category: true,
  status: true,
  reason: true,
  messageId: true,
  messageContent: true,
  conversationId: true,
  targetUserId: true,
  resolution: true,
  resolvedById: true,
  resolvedAt: true,
  createdAt: true,
  reporter: { select: PUBLIC_USER_SELECT },
  targetUser: { select: PUBLIC_USER_SELECT },
  message: { select: { deletedAt: true } },
  conversation: { select: { title: true } },
} as const satisfies Prisma.ReportSelect;

type ReportRow = Prisma.ReportGetPayload<{ select: typeof REPORT_SELECT }>;

/**
 * Abuse reports (required of any app with user content by the app stores): users report a
 * message, a group or a person; administrators review the queue and act — delete the message
 * for everyone, suspend the account — or dismiss the report.
 *
 * - A message can only be reported by someone who can see it; its sender is reported with it,
 *   and its text is copied into the report, so the evidence survives a deletion.
 * - One open report per reporter and target (`open_key`, unique): filing again, even at the
 *   same moment, returns the existing one.
 * - The reporter's identity is never shown to the reported user (there is no such API).
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly blocks: BlocksService,
    private readonly messages: MessagesService,
    private readonly users: UsersService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(ReportsService.name);
  }

  async create(
    reporterId: string,
    input: ReportInput,
  ): Promise<{ report: ReportReceiptDto; created: boolean }> {
    const target = await this.resolveTarget(reporterId, input);
    if (target.targetUserId === reporterId) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.CANNOT_REPORT_SELF,
        'You cannot report yourself',
      );
    }

    const { report, created } = await this.fileOnce(reporterId, input, target);
    if (input.block === true && target.targetUserId !== null) {
      await this.blocks.block(reporterId, target.targetUserId);
    }
    return { report, created };
  }

  /**
   * Creates the report unless the same one is open. `open_key` is unique, so of two identical
   * reports filed at the same moment one is created and the other returns it.
   */
  private async fileOnce(
    reporterId: string,
    input: ReportInput,
    target: ReportTarget,
  ): Promise<{ report: ReportReceiptDto; created: boolean }> {
    const openKey = [reporterId, target.targetUserId, target.messageId, target.conversationId]
      .map((id) => id ?? '-')
      .join(':');
    const select = { id: true, status: true, createdAt: true } as const;
    const open = await this.prisma.report.findUnique({ where: { openKey }, select });
    if (open !== null) return { report: open, created: false };
    try {
      const report = await this.prisma.report.create({
        data: {
          reporterId,
          ...target,
          category: input.category,
          reason: input.details === '' ? null : (input.details ?? null),
          openKey,
        },
        select,
      });
      this.logger.info(
        { event: 'report_filed', reportId: report.id, category: input.category },
        'Abuse report filed',
      );
      return { report, created: true };
    } catch (error: unknown) {
      if (uniqueViolation(error) === undefined) throw error;
      const winner = await this.prisma.report.findUnique({ where: { openKey }, select });
      // Decided in the instant between the two statements: report the conflict as it was.
      if (winner === null) throw error;
      return { report: winner, created: false };
    }
  }

  async list(
    status: ReportStatus,
    options: { cursor?: string | undefined; limit?: number | undefined },
  ): Promise<Page<ReportDto>> {
    const limit = options.limit ?? DEFAULT_PAGE_SIZE;
    const after =
      options.cursor === undefined ? undefined : decodeCursor(options.cursor, isTimeIdCursor);
    const rows = await this.prisma.report.findMany({
      where: {
        status,
        ...(after === undefined
          ? {}
          : {
              createdAt: { lte: new Date(after.t) },
              OR: [{ createdAt: { lt: new Date(after.t) } }, { id: { lt: after.i } }],
            }),
      },
      // Oldest first: the queue is worked in order.
      orderBy: [{ createdAt: status === 'OPEN' ? 'asc' : 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: REPORT_SELECT,
    });
    const counts = await this.openCounts(rows.map((row) => row.targetUserId));
    return toPage(
      rows,
      limit,
      (row) => toReportDto(row, counts),
      (row) => ({ t: row.createdAt.toISOString(), i: row.id }),
    );
  }

  async get(reportId: string): Promise<ReportDto> {
    const row = await this.prisma.report.findUnique({
      where: { id: reportId },
      select: REPORT_SELECT,
    });
    if (row === null) throw reportNotFound();
    return toReportDto(row, await this.openCounts([row.targetUserId]));
  }

  /** Closes an open report, applying the chosen actions. Each report is decided once. */
  async resolve(adminId: string, reportId: string, decision: ResolveReportDto): Promise<ReportDto> {
    const report = await this.prisma.report.findUnique({
      where: { id: reportId },
      select: { status: true, messageId: true, targetUserId: true },
    });
    if (report === null) throw reportNotFound();
    const closed = await this.prisma.report.updateMany({
      where: { id: reportId, status: 'OPEN' },
      data: {
        status: decision.status,
        resolution: decision.resolution ?? null,
        resolvedById: adminId,
        resolvedAt: new Date(),
        openKey: null,
      },
    });
    if (closed.count === 0) {
      throw new AppException(
        HttpStatus.CONFLICT,
        ErrorCode.REPORT_ALREADY_CLOSED,
        'This report was already decided',
      );
    }

    const actions: string[] = [];
    if (decision.deleteMessage === true && report.messageId !== null) {
      if (await this.messages.deleteAsModerator(adminId, report.messageId)) {
        actions.push('message_deleted');
      }
    }
    if (decision.suspendUser === true && report.targetUserId !== null) {
      await this.users.setStatus(adminId, report.targetUserId, 'SUSPENDED');
      actions.push('user_suspended');
    }
    this.logger.info(
      { event: 'report_resolved', reportId, adminId, status: decision.status, actions },
      'Abuse report decided',
    );
    return this.get(reportId);
  }

  private async resolveTarget(reporterId: string, input: ReportInput): Promise<ReportTarget> {
    if (input.messageId !== undefined) {
      const message = await this.prisma.message.findUnique({
        where: { id: input.messageId },
        select: { conversationId: true, senderId: true, content: true, type: true },
      });
      // Only someone who can see the message may report it; others learn nothing about it.
      if (
        message === null ||
        message.type === 'SYSTEM' ||
        !(await this.access.isMember(message.conversationId, reporterId))
      ) {
        throw new AppException(
          HttpStatus.NOT_FOUND,
          ErrorCode.MESSAGE_NOT_FOUND,
          'Message not found',
        );
      }
      return {
        targetUserId: message.senderId,
        messageId: input.messageId,
        conversationId: message.conversationId,
        messageContent: message.content,
      };
    }
    if (input.conversationId !== undefined) {
      const membership = await this.access.requireMember(input.conversationId, reporterId);
      if (membership.type !== 'GROUP') {
        // In a direct conversation, the other person is the one to report.
        throw new AppException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ErrorCode.NOT_A_GROUP,
          'Report the person instead (userId)',
        );
      }
      return {
        targetUserId: null,
        messageId: null,
        conversationId: input.conversationId,
        messageContent: null,
      };
    }
    if (input.userId !== undefined) {
      const user = await this.prisma.user.findUnique({
        where: { id: input.userId },
        select: { id: true },
      });
      if (user === null) {
        throw new AppException(HttpStatus.NOT_FOUND, ErrorCode.USER_NOT_FOUND, 'User not found');
      }
      return { targetUserId: user.id, messageId: null, conversationId: null, messageContent: null };
    }
    throw new AppException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.VALIDATION_FAILED,
      'Name what you report: messageId, conversationId or userId',
      [
        {
          field: 'messageId',
          rule: 'oneTarget',
          message: 'One of messageId, conversationId, userId',
        },
      ],
    );
  }

  private async openCounts(userIds: (string | null)[]): Promise<Map<string, number>> {
    const ids = [...new Set(userIds.filter((id): id is string => id !== null))];
    if (ids.length === 0) return new Map();
    const groups = await this.prisma.report.groupBy({
      by: ['targetUserId'],
      where: { status: 'OPEN', targetUserId: { in: ids } },
      _count: { _all: true },
    });
    return new Map(groups.map((group) => [group.targetUserId ?? '', group._count._all]));
  }
}

function toReportDto(row: ReportRow, openCounts: Map<string, number>): ReportDto {
  return {
    id: row.id,
    category: row.category,
    status: row.status,
    details: row.reason,
    reporter: toPublicUserDto(row.reporter),
    targetUser: row.targetUser === null ? null : toPublicUserDto(row.targetUser),
    messageId: row.messageId,
    messageContent: row.messageContent,
    // A purged message (disappearing timer) nulls `message_id` itself (ON DELETE SET NULL).
    messageDeleted: row.message === null ? null : row.message.deletedAt !== null,
    conversationId: row.conversationId,
    conversationTitle: row.conversation?.title ?? null,
    openReportsAgainstUser: row.targetUserId === null ? 0 : (openCounts.get(row.targetUserId) ?? 0),
    resolution: row.resolution,
    resolvedById: row.resolvedById,
    resolvedAt: row.resolvedAt,
    createdAt: row.createdAt,
  };
}

function reportNotFound(): AppException {
  return new AppException(HttpStatus.NOT_FOUND, ErrorCode.REPORT_NOT_FOUND, 'Report not found');
}
