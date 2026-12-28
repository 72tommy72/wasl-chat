import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators/auth.decorators';
import type { Page } from '../common/pagination/cursor';
import { ListAdminUsersQueryDto, SetUserStatusDto } from '../users/dto/update-profile.dto';
import { AdminUserDto, MeDto, toMeDto } from '../users/dto/user.dto';
import { UsersService } from '../users/users.service';

/** Platform administration. Every route requires the ADMIN role. */
@ApiTags('admin')
@ApiBearerAuth()
@Roles('ADMIN')
@ApiForbiddenResponse({ description: 'INSUFFICIENT_ROLE' })
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @ApiOperation({ summary: 'List accounts (newest first), filter by status or search text' })
  async list(@Query() query: ListAdminUsersQueryDto): Promise<Page<AdminUserDto>> {
    return this.users.listForAdmin(query, query.limit);
  }

  @Patch(':userId/status')
  @ApiOperation({ summary: 'Suspend or reactivate an account (suspension ends all sessions)' })
  @ApiOkResponse({ type: MeDto })
  async setStatus(
    @CurrentUser() admin: AuthUser,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: SetUserStatusDto,
  ): Promise<MeDto> {
    return toMeDto(await this.users.setStatus(admin.id, userId, dto.status, dto.reason));
  }
}
