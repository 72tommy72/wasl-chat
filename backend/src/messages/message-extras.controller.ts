import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/auth.decorators';
import { RequestValidationException } from '../common/errors/app.exception';
import type { Page } from '../common/pagination/cursor';
import { RateLimit } from '../common/rate-limit/rate-limit.decorator';
import { MessageDto, MessagePageDto, ReactionDto, ThreadQueryDto } from './dto/message.dto';
import { PIN_LIMITS, REACTION_LIMITS } from './message.limits';
import { MessagesService } from './messages.service';
import { PinsService } from './pins.service';
import { ReactionsService } from './reactions.service';

const EMOJI = /^\p{RGI_Emoji}$/v;

/** Reactions, pins and threads of a conversation's messages. */
@ApiTags('messages')
@ApiBearerAuth()
@Controller('conversations/:conversationId')
export class MessageExtrasController {
  constructor(
    private readonly messages: MessagesService,
    private readonly reactions: ReactionsService,
    private readonly pins: PinsService,
  ) {}

  @Post('messages/:messageId/reactions')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit(...REACTION_LIMITS)
  @ApiOperation({ summary: 'React with an emoji (idempotent; up to 5 per message)' })
  @ApiNoContentResponse()
  async react(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @Body() dto: ReactionDto,
  ): Promise<void> {
    await this.reactions.add(user.id, conversationId, messageId, dto.emoji);
  }

  @Delete('messages/:messageId/reactions/:emoji')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit(...REACTION_LIMITS)
  @ApiOperation({ summary: 'Remove my reaction (URL-encoded emoji; idempotent)' })
  @ApiNoContentResponse()
  async unreact(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @Param('emoji') emoji: string,
  ): Promise<void> {
    if (!EMOJI.test(emoji)) {
      throw new RequestValidationException([
        { field: 'emoji', rule: 'matches', message: 'emoji must be a single emoji' },
      ]);
    }
    await this.reactions.remove(user.id, conversationId, messageId, emoji);
  }

  @Get('messages/:messageId/thread')
  @ApiOperation({ summary: 'Replies in the thread of a message, oldest first' })
  @ApiOkResponse({ type: MessagePageDto })
  async thread(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @Query() query: ThreadQueryDto,
  ): Promise<Page<MessageDto>> {
    return this.messages.listThread(user.id, conversationId, messageId, query);
  }

  @Get('pins')
  @ApiOperation({ summary: 'Pinned messages, newest pin first' })
  @ApiOkResponse({ type: [MessageDto] })
  async listPins(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
  ): Promise<MessageDto[]> {
    return this.pins.list(user.id, conversationId);
  }

  @Post('messages/:messageId/pin')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit(...PIN_LIMITS)
  @ApiOperation({ summary: 'Pin a message (group admins; either person in a direct chat)' })
  @ApiNoContentResponse()
  async pin(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ): Promise<void> {
    await this.pins.pin(user.id, conversationId, messageId);
  }

  @Delete('messages/:messageId/pin')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit(...PIN_LIMITS)
  @ApiOperation({ summary: 'Unpin a message' })
  @ApiNoContentResponse()
  async unpin(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ): Promise<void> {
    await this.pins.unpin(user.id, conversationId, messageId);
  }
}
