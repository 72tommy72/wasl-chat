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
  Put,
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
import { PageQueryDto, type Page } from '../common/pagination/cursor';
import { byUser, HOUR, MINUTE, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import { ConversationsService } from './conversations.service';
import {
  AddMembersDto,
  ChangeRoleDto,
  ClearedDto,
  ConversationDetailDto,
  ConversationPageDto,
  CreateConversationDto,
  DraftDto,
  MemberDto,
  FolderDto,
  MuteDto,
  TransferOwnershipDto,
  UpdateConversationDto,
  type ConversationDto,
} from './dto/conversation.dto';

const conversationId = (): ParseUUIDPipe => new ParseUUIDPipe();

@ApiTags('conversations')
@ApiBearerAuth()
@Controller('conversations')
export class ConversationsController {
  constructor(private readonly conversations: ConversationsService) {}

  @Post()
  @RateLimit(
    { name: 'conversations:create:user', limit: 30, windowSeconds: MINUTE, key: byUser },
    { name: 'conversations:create:user:hour', limit: 300, windowSeconds: HOUR, key: byUser },
  )
  @ApiOperation({
    summary: 'Open a direct conversation (idempotent) or create a group',
    description:
      'DIRECT returns the existing conversation with that user (200) or creates it (201). ' +
      'GROUP always creates a new group (201) with you as owner.',
  })
  @ApiCreatedResponse({ type: ConversationDetailDto })
  @ApiOkResponse({ type: ConversationDetailDto, description: 'DIRECT: already existed' })
  async create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateConversationDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConversationDetailDto> {
    if (dto.type === 'DIRECT') {
      const { conversation, created } = await this.conversations.openDirect(
        user.id,
        dto.userId ?? '',
      );
      res.status(created ? HttpStatus.CREATED : HttpStatus.OK);
      return conversation;
    }
    return this.conversations.createGroup(user.id, {
      title: dto.title ?? '',
      description: dto.description,
      memberIds: dto.memberIds ?? [],
    });
  }

  @Get()
  @ApiOperation({ summary: 'My conversations, most recently active first' })
  @ApiOkResponse({ type: ConversationPageDto })
  async list(
    @CurrentUser() user: AuthUser,
    @Query() query: PageQueryDto,
  ): Promise<Page<ConversationDto>> {
    return this.conversations.list(user.id, query.cursor, query.limit);
  }

  @Get(':conversationId')
  @ApiOperation({ summary: 'A conversation with its members (404 if you are not a member)' })
  @ApiOkResponse({ type: ConversationDetailDto })
  async get(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
  ): Promise<ConversationDetailDto> {
    return this.conversations.get(user.id, id);
  }

  @Patch(':conversationId')
  @ApiOperation({ summary: 'Change title, description (groups) or disappearing messages' })
  @ApiOkResponse({ type: ConversationDetailDto })
  async update(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
    @Body() dto: UpdateConversationDto,
  ): Promise<ConversationDetailDto> {
    return this.conversations.update(user.id, id, dto);
  }

  @Put(':conversationId/folder')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'File the chat under my "Work" folder, or take it out (null)' })
  @ApiNoContentResponse()
  async setFolder(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
    @Body() dto: FolderDto,
  ): Promise<void> {
    await this.conversations.setFolder(user.id, id, dto.folder);
  }

  @Put(':conversationId/mute')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Mute notifications until a time; null unmutes' })
  @ApiNoContentResponse()
  async mute(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
    @Body() dto: MuteDto,
  ): Promise<void> {
    await this.conversations.mute(
      user.id,
      id,
      dto.until === null ? null : new Date(dto.until),
      user.sessionId,
    );
  }

  @Put(':conversationId/draft')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit({ name: 'conversations:drafts:user', limit: 120, windowSeconds: MINUTE, key: byUser })
  @ApiOperation({
    summary: 'Save my unsent text (empty clears it); my other devices get it in realtime',
  })
  @ApiNoContentResponse()
  async setDraft(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
    @Body() dto: DraftDto,
  ): Promise<void> {
    await this.conversations.setDraft(user.id, id, dto.content, user.sessionId);
  }

  @Post(':conversationId/clear')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Clear chat: hide every message so far, for me only',
    description: 'Everyone else keeps the history; new messages appear as usual.',
  })
  @ApiOkResponse({ type: ClearedDto })
  async clear(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
  ): Promise<ClearedDto> {
    return this.conversations.clearHistory(user.id, id, user.sessionId);
  }

  @Post(':conversationId/members')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ name: 'conversations:members:user', limit: 60, windowSeconds: MINUTE, key: byUser })
  @ApiOperation({ summary: 'Add members to a group (admins; existing members are skipped)' })
  @ApiOkResponse({ type: ConversationDetailDto })
  async addMembers(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
    @Body() dto: AddMembersDto,
  ): Promise<ConversationDetailDto> {
    return this.conversations.addMembers(user.id, id, dto.userIds);
  }

  @Delete(':conversationId/members/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Remove a member (admins remove members, the owner removes anyone; self = leave)',
  })
  @ApiNoContentResponse()
  async removeMember(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
  ): Promise<void> {
    await this.conversations.removeMember(user.id, id, userId);
  }

  @Patch(':conversationId/members/:userId')
  @ApiOperation({ summary: 'Promote to admin or demote to member (owner only)' })
  @ApiOkResponse({ type: MemberDto })
  async changeRole(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: ChangeRoleDto,
  ): Promise<MemberDto> {
    return this.conversations.changeRole(user.id, id, userId, dto.role);
  }

  @Post(':conversationId/transfer-ownership')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Make another member the owner; you become an admin' })
  @ApiOkResponse({ type: ConversationDetailDto })
  async transferOwnership(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
    @Body() dto: TransferOwnershipDto,
  ): Promise<ConversationDetailDto> {
    return this.conversations.transferOwnership(user.id, id, dto.userId);
  }

  @Post(':conversationId/leave')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Leave a group (ownership passes on if you are the owner)' })
  @ApiNoContentResponse()
  async leave(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', conversationId()) id: string,
  ): Promise<void> {
    await this.conversations.leave(user.id, id);
  }
}
