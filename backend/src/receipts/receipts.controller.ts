import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/auth.decorators';
import { RateLimit } from '../common/rate-limit/rate-limit.decorator';
import { RECEIPT_LIMITS } from '../messages/message.limits';
import { MarkPositionDto, MessageReceiptsDto, ReadStateDto } from './dto/receipt.dto';
import { ReceiptsService } from './receipts.service';

@ApiTags('receipts')
@ApiBearerAuth()
@Controller('conversations/:conversationId')
export class ReceiptsController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Post('read')
  @HttpCode(HttpStatus.OK)
  @RateLimit(...RECEIPT_LIMITS)
  @ApiOperation({ summary: 'Mark everything up to seq as read (also as delivered)' })
  @ApiOkResponse({ type: ReadStateDto })
  async read(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Body() dto: MarkPositionDto,
  ): Promise<ReadStateDto> {
    return this.receipts.markRead(user.id, conversationId, dto.seq, user.sessionId);
  }

  @Post('delivered')
  @HttpCode(HttpStatus.OK)
  @RateLimit(...RECEIPT_LIMITS)
  @ApiOperation({ summary: 'Mark everything up to seq as delivered to this device' })
  @ApiOkResponse({ type: ReadStateDto })
  async delivered(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Body() dto: MarkPositionDto,
  ): Promise<ReadStateDto> {
    return this.receipts.markDelivered(user.id, conversationId, dto.seq);
  }

  @Get('messages/:messageId/receipts')
  @ApiOperation({ summary: 'Who has read or received a message' })
  @ApiOkResponse({ type: MessageReceiptsDto })
  async forMessage(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ): Promise<MessageReceiptsDto> {
    return this.receipts.forMessage(user.id, conversationId, messageId);
  }
}
