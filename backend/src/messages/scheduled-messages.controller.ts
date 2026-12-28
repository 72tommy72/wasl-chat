import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/auth.decorators';
import { byUser, HOUR, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import {
  CreateScheduledMessageDto,
  ListScheduledQueryDto,
  ScheduledMessageDto,
  UpdateScheduledMessageDto,
} from './dto/scheduled-message.dto';
import { ScheduledMessagesService } from './scheduled-messages.service';

@ApiTags('scheduled messages')
@ApiBearerAuth()
@Controller()
export class ScheduledMessagesController {
  constructor(private readonly scheduled: ScheduledMessagesService) {}

  @Post('conversations/:conversationId/scheduled-messages')
  @RateLimit({ name: 'scheduled:create:user', limit: 100, windowSeconds: HOUR, key: byUser })
  @ApiOperation({ summary: 'Schedule a message (10 seconds to 365 days ahead)' })
  @ApiCreatedResponse({ type: ScheduledMessageDto })
  async create(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Body() dto: CreateScheduledMessageDto,
  ): Promise<ScheduledMessageDto> {
    return this.scheduled.create(user.id, conversationId, {
      content: dto.content,
      scheduledFor: new Date(dto.scheduledFor),
      replyToId: dto.replyToId,
    });
  }

  @Get('scheduled-messages')
  @ApiOperation({ summary: 'My pending scheduled messages, soonest first' })
  @ApiOkResponse({ type: [ScheduledMessageDto] })
  async list(
    @CurrentUser() user: AuthUser,
    @Query() query: ListScheduledQueryDto,
  ): Promise<ScheduledMessageDto[]> {
    return this.scheduled.list(user.id, query.conversationId);
  }

  @Patch('scheduled-messages/:id')
  @ApiOperation({ summary: 'Change the text or time of a pending scheduled message' })
  @ApiOkResponse({ type: ScheduledMessageDto })
  async update(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateScheduledMessageDto,
  ): Promise<ScheduledMessageDto> {
    return this.scheduled.update(user.id, id, {
      content: dto.content,
      scheduledFor: dto.scheduledFor === undefined ? undefined : new Date(dto.scheduledFor),
    });
  }

  @Delete('scheduled-messages/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Cancel a pending scheduled message' })
  @ApiNoContentResponse()
  async cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.scheduled.cancel(user.id, id);
  }
}
