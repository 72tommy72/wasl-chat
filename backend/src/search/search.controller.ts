import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/auth.decorators';
import type { Page } from '../common/pagination/cursor';
import { byUser, MINUTE, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import type { ConversationDto } from '../conversations/dto/conversation.dto';
import type { MessageDto } from '../messages/dto/message.dto';
import type { PublicUserDto } from '../users/dto/user.dto';
import {
  ConversationSearchResultDto,
  MessageSearchPageDto,
  MessageSearchQueryDto,
  SearchQueryDto,
  UserSearchResultDto,
} from './dto/search.dto';
import { SearchService } from './search.service';

/** Searching is expensive compared with reads; the limits also slow down user enumeration. */
const SEARCH_LIMIT = { name: 'search:user', limit: 60, windowSeconds: MINUTE, key: byUser };

@ApiTags('search')
@ApiBearerAuth()
@Controller('search')
@RateLimit(SEARCH_LIMIT)
export class SearchController {
  constructor(private readonly search: SearchService) {}

  @Get('messages')
  @ApiOperation({
    summary: 'Search messages in my conversations',
    description: 'Literal, case-insensitive substring match; newest first.',
  })
  @ApiOkResponse({ type: MessageSearchPageDto })
  async messages(
    @CurrentUser() user: AuthUser,
    @Query() query: MessageSearchQueryDto,
  ): Promise<Page<MessageDto>> {
    return this.search.messages(user.id, {
      query: query.q,
      conversationId: query.conversationId,
      cursor: query.cursor,
      limit: query.limit,
    });
  }

  @Get('users')
  @ApiOperation({ summary: 'Find people by username prefix or display name' })
  @ApiOkResponse({ type: UserSearchResultDto })
  async users(
    @CurrentUser() user: AuthUser,
    @Query() query: SearchQueryDto,
  ): Promise<{ data: PublicUserDto[] }> {
    return { data: await this.search.users(user.id, query.q) };
  }

  @Get('conversations')
  @ApiOperation({ summary: 'Find my conversations by group title or contact name' })
  @ApiOkResponse({ type: ConversationSearchResultDto })
  async conversations(
    @CurrentUser() user: AuthUser,
    @Query() query: SearchQueryDto,
  ): Promise<{ data: ConversationDto[] }> {
    return { data: await this.search.conversations(user.id, query.q) };
  }
}
