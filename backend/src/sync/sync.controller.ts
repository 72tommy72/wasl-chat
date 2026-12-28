import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiGoneResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/auth.decorators';
import { byUser, MINUTE, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import { SyncChangesDto, SyncChangesQueryDto, SyncStateDto } from './sync.dto';
import { SyncService } from './sync.service';

@ApiTags('sync')
@ApiBearerAuth()
@Controller('sync')
@RateLimit({ name: 'sync:user', limit: 120, windowSeconds: MINUTE, key: byUser })
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Get('state')
  @ApiOperation({
    summary: 'Snapshot of my conversations and positions, for reconciling a local copy',
  })
  @ApiOkResponse({ type: SyncStateDto })
  async state(@CurrentUser() user: AuthUser): Promise<SyncStateDto> {
    return this.sync.state(user.id);
  }

  @Get('changes')
  @ApiOperation({
    summary: 'Messages created or changed since a token (edits, deletions, reactions, pins)',
  })
  @ApiOkResponse({ type: SyncChangesDto })
  @ApiGoneResponse({ description: 'SYNC_TOKEN_EXPIRED: token older than 30 days; resync' })
  async changes(
    @CurrentUser() user: AuthUser,
    @Query() query: SyncChangesQueryDto,
  ): Promise<SyncChangesDto> {
    return this.sync.changes(user.id, query.since, query.limit);
  }
}
