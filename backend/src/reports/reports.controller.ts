import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators/auth.decorators';
import type { Page } from '../common/pagination/cursor';
import { byUser, HOUR, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import {
  CreateReportDto,
  ListReportsQueryDto,
  ReportDto,
  ReportPageDto,
  ReportReceiptDto,
  ResolveReportDto,
} from './dto/report.dto';
import { ReportsService } from './reports.service';

@ApiTags('reports')
@ApiBearerAuth()
@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Post()
  @RateLimit({ name: 'reports:create:user', limit: 20, windowSeconds: HOUR, key: byUser })
  @ApiOperation({
    summary: 'Report a message, a group or a user to the moderators',
    description:
      'Give exactly one of `messageId`, `conversationId` (a group) or `userId`. Filing the ' +
      'same report again returns the open one (200). `block: true` also blocks the user.',
  })
  @ApiCreatedResponse({ type: ReportReceiptDto })
  @ApiOkResponse({ type: ReportReceiptDto, description: 'An open report for this already exists' })
  async create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateReportDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReportReceiptDto> {
    const { report, created } = await this.reports.create(user.id, dto);
    if (!created) res.status(HttpStatus.OK);
    return report;
  }
}

/** The moderation queue. Every route requires the ADMIN role. */
@ApiTags('admin')
@ApiBearerAuth()
@Roles('ADMIN')
@ApiForbiddenResponse({ description: 'INSUFFICIENT_ROLE' })
@Controller('admin/reports')
export class AdminReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get()
  @ApiOperation({ summary: 'Reports by status (open: oldest first; closed: newest first)' })
  @ApiOkResponse({ type: ReportPageDto })
  async list(@Query() query: ListReportsQueryDto): Promise<Page<ReportDto>> {
    return this.reports.list(query.status ?? 'OPEN', query);
  }

  @Get(':reportId')
  @ApiOperation({ summary: 'One report with its evidence' })
  @ApiOkResponse({ type: ReportDto })
  async get(@Param('reportId', new ParseUUIDPipe()) reportId: string): Promise<ReportDto> {
    return this.reports.get(reportId);
  }

  @Patch(':reportId')
  @ApiOperation({
    summary:
      'Decide a report: resolve (optionally deleting the message or suspending the user) or dismiss',
  })
  @ApiOkResponse({ type: ReportDto })
  async resolve(
    @CurrentUser() admin: AuthUser,
    @Param('reportId', new ParseUUIDPipe()) reportId: string,
    @Body() dto: ResolveReportDto,
  ): Promise<ReportDto> {
    return this.reports.resolve(admin.id, reportId, dto);
  }
}
