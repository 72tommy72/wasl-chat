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
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/auth.decorators';
import type { Page } from '../common/pagination/cursor';
import { RateLimit } from '../common/rate-limit/rate-limit.decorator';
import {
  EditMessageDto,
  ForwardMessageDto,
  ListMessagesQueryDto,
  MessageDto,
  MessagePageDto,
  SendMessageDto,
} from './dto/message.dto';
import { MESSAGE_CHANGE_LIMITS, MESSAGE_SEND_LIMITS } from './message.limits';
import { MessagesService, type SendResult } from './messages.service';

@ApiTags('messages')
@ApiBearerAuth()
@Controller('conversations/:conversationId/messages')
export class MessagesController {
  constructor(private readonly messages: MessagesService) {}

  @Post()
  @RateLimit(...MESSAGE_SEND_LIMITS)
  @ApiOperation({
    summary: 'Send a message',
    description:
      'Idempotent per clientMessageId: a retry returns the original message with 200; reusing ' +
      'the key for different content is 409 IDEMPOTENCY_KEY_REUSED.',
  })
  @ApiCreatedResponse({ type: MessageDto })
  @ApiOkResponse({ type: MessageDto, description: 'Retry of an earlier send' })
  async send(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Body() dto: SendMessageDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MessageDto> {
    return respond(res, await this.messages.send(user.id, conversationId, dto));
  }

  @Get()
  @ApiOperation({
    summary: 'Message history',
    description:
      'Newest first, paging backwards with `cursor`. With `after=<seq>`, oldest first from that ' +
      'position (catch-up after reconnecting). Thread replies are not part of the main timeline.',
  })
  @ApiOkResponse({ type: MessagePageDto })
  async list(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Query() query: ListMessagesQueryDto,
  ): Promise<Page<MessageDto>> {
    return this.messages.list(user.id, conversationId, query);
  }

  @Get(':messageId')
  @ApiOperation({ summary: 'One message' })
  @ApiOkResponse({ type: MessageDto })
  async get(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ): Promise<MessageDto> {
    return this.messages.get(user.id, conversationId, messageId);
  }

  @Patch(':messageId')
  @RateLimit(...MESSAGE_CHANGE_LIMITS)
  @ApiOperation({ summary: 'Edit your message (within 15 minutes of sending)' })
  @ApiOkResponse({ type: MessageDto })
  async edit(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @Body() dto: EditMessageDto,
  ): Promise<MessageDto> {
    return this.messages.edit(user.id, conversationId, messageId, dto.content);
  }

  @Delete(':messageId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit(...MESSAGE_CHANGE_LIMITS)
  @ApiOperation({
    summary: 'Delete a message for everyone (yours; or anyone’s as a group admin). Idempotent.',
  })
  @ApiNoContentResponse()
  async delete(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ): Promise<void> {
    await this.messages.delete(user.id, conversationId, messageId);
  }

  @Post(':messageId/hide')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit(...MESSAGE_CHANGE_LIMITS)
  @ApiOperation({
    summary:
      'Delete for me: hide a message on all my devices (everyone else keeps it). Idempotent.',
  })
  @ApiNoContentResponse()
  async hide(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ): Promise<void> {
    await this.messages.hide(user.id, conversationId, messageId, user.sessionId);
  }

  @Post(':messageId/forward')
  @RateLimit(...MESSAGE_SEND_LIMITS)
  @ApiOperation({ summary: 'Forward a message to another conversation' })
  @ApiCreatedResponse({ type: MessageDto })
  @ApiOkResponse({ type: MessageDto, description: 'Retry of an earlier forward' })
  async forward(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @Body() dto: ForwardMessageDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MessageDto> {
    return respond(res, await this.messages.forward(user.id, conversationId, messageId, dto));
  }
}

function respond(res: Response, result: SendResult): MessageDto {
  res.status(result.created ? HttpStatus.CREATED : HttpStatus.OK);
  return result.message;
}
