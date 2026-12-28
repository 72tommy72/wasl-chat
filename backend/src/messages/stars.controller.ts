import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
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
import { MessageDto } from './dto/message.dto';
import { StarsService } from './stars.service';

@ApiTags('messages')
@ApiBearerAuth()
@Controller('starred')
export class StarsController {
  constructor(private readonly stars: StarsService) {}

  @Get()
  @ApiOperation({ summary: 'My starred messages (newest star first)' })
  @ApiOkResponse({ type: [MessageDto] })
  async list(@CurrentUser() user: AuthUser): Promise<MessageDto[]> {
    return this.stars.list(user.id);
  }

  @Get('ids')
  @ApiOperation({ summary: 'Ids of my starred messages' })
  async ids(@CurrentUser() user: AuthUser): Promise<string[]> {
    return this.stars.ids(user.id);
  }

  @Put(':messageId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Star a message (private, idempotent)' })
  @ApiNoContentResponse()
  async star(
    @CurrentUser() user: AuthUser,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ): Promise<void> {
    await this.stars.star(user.id, messageId);
  }

  @Delete(':messageId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove a star' })
  @ApiNoContentResponse()
  async unstar(
    @CurrentUser() user: AuthUser,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ): Promise<void> {
    await this.stars.unstar(user.id, messageId);
  }
}
