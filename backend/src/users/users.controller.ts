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
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/auth.decorators';
import { PageQueryDto, type Page } from '../common/pagination/cursor';
import { byUser, HOUR, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import { BlocksService } from './blocks.service';
import { DeactivateAccountDto, UpdateProfileDto } from './dto/update-profile.dto';
import { MeDto, PublicUserDto, toMeDto } from './dto/user.dto';
import { UsersService, type BlockedUserDto } from './users.service';

@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly blocks: BlocksService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'My profile (includes private fields)' })
  @ApiOkResponse({ type: MeDto })
  async me(@CurrentUser() user: AuthUser): Promise<MeDto> {
    return toMeDto(await this.users.getMe(user.id));
  }

  @Patch('me')
  @ApiOperation({ summary: 'Update username, display name or bio' })
  @ApiOkResponse({ type: MeDto })
  async updateMe(@CurrentUser() user: AuthUser, @Body() dto: UpdateProfileDto): Promise<MeDto> {
    return toMeDto(await this.users.updateMe(user.id, dto));
  }

  @Post('me/deactivate')
  @HttpCode(HttpStatus.NO_CONTENT)
  // Password-checked: limited like change-password (no guessing with a stolen access token).
  @RateLimit({ name: 'users:deactivate:user', limit: 5, windowSeconds: HOUR, key: byUser })
  @ApiOperation({
    summary: 'Delete my account (profile anonymised, all sessions end; messages remain)',
  })
  @ApiNoContentResponse()
  async deactivate(
    @CurrentUser() user: AuthUser,
    @Body() dto: DeactivateAccountDto,
  ): Promise<void> {
    await this.users.deactivate(user.id, dto.password);
  }

  @Get('me/blocks')
  @ApiOperation({ summary: 'Users I have blocked' })
  async myBlocks(
    @CurrentUser() user: AuthUser,
    @Query() query: PageQueryDto,
  ): Promise<Page<BlockedUserDto>> {
    return this.users.listBlocks(user.id, query.cursor, query.limit);
  }

  @Get('by-username/:username')
  @ApiOperation({ summary: 'Public profile by username' })
  @ApiOkResponse({ type: PublicUserDto })
  async byUsername(
    @CurrentUser() user: AuthUser,
    @Param('username') username: string,
  ): Promise<PublicUserDto> {
    return this.users.getByUsername(user.id, username);
  }

  @Get(':userId')
  @ApiOperation({ summary: 'Public profile' })
  @ApiOkResponse({ type: PublicUserDto })
  async byId(
    @CurrentUser() user: AuthUser,
    @Param('userId', new ParseUUIDPipe()) userId: string,
  ): Promise<PublicUserDto> {
    return this.users.getPublic(user.id, userId);
  }

  @Post(':userId/block')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Block a user (idempotent)' })
  @ApiNoContentResponse()
  async block(
    @CurrentUser() user: AuthUser,
    @Param('userId', new ParseUUIDPipe()) userId: string,
  ): Promise<void> {
    await this.blocks.block(user.id, userId);
  }

  @Delete(':userId/block')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Unblock a user (idempotent)' })
  @ApiNoContentResponse()
  async unblock(
    @CurrentUser() user: AuthUser,
    @Param('userId', new ParseUUIDPipe()) userId: string,
  ): Promise<void> {
    await this.blocks.unblock(user.id, userId);
  }
}
