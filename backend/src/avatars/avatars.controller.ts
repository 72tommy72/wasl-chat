import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import type { UploadedFile as Upload } from '../attachments/attachments.service';
import { MULTIPART_FILE_BODY, uploadOptions } from '../attachments/upload';
import { UploadCleanupInterceptor } from '../attachments/upload-cleanup';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, Public } from '../auth/decorators/auth.decorators';
import { RequestValidationException } from '../common/errors/app.exception';
import { byUser, HOUR, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import { AvatarsService, MAX_AVATAR_BYTES } from './avatars.service';

class AvatarDto {
  @ApiProperty({ example: '/api/v1/avatars/5b0f…e1.webp' })
  avatarUrl!: string;
}

const AVATAR_LIMIT = { name: 'avatars:upload:user', limit: 20, windowSeconds: HOUR, key: byUser };

function required(file: Upload | undefined): Upload {
  if (file === undefined) {
    throw new RequestValidationException([
      { field: 'file', rule: 'isDefined', message: 'A multipart field "file" is required' },
    ]);
  }
  return file;
}

@ApiTags('avatars')
@Controller()
export class AvatarsController {
  constructor(private readonly avatars: AvatarsService) {}

  @Put('users/me/avatar')
  @ApiBearerAuth()
  @RateLimit(AVATAR_LIMIT)
  @UseInterceptors(
    FileInterceptor('file', uploadOptions(MAX_AVATAR_BYTES)),
    UploadCleanupInterceptor,
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody(MULTIPART_FILE_BODY)
  @ApiOperation({ summary: 'Set my avatar (JPEG, PNG, GIF or WebP, up to 5 MB)' })
  @ApiOkResponse({ type: AvatarDto })
  async setMine(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Upload | undefined,
  ): Promise<AvatarDto> {
    return this.avatars.setUserAvatar(user.id, required(file));
  }

  @Delete('users/me/avatar')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove my avatar' })
  @ApiNoContentResponse()
  async removeMine(@CurrentUser() user: AuthUser): Promise<void> {
    await this.avatars.removeUserAvatar(user.id);
  }

  @Put('conversations/:conversationId/avatar')
  @ApiBearerAuth()
  @RateLimit(AVATAR_LIMIT)
  @UseInterceptors(
    FileInterceptor('file', uploadOptions(MAX_AVATAR_BYTES)),
    UploadCleanupInterceptor,
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody(MULTIPART_FILE_BODY)
  @ApiOperation({ summary: 'Set a group avatar (admins)' })
  @ApiOkResponse({ type: AvatarDto })
  async setGroup(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @UploadedFile() file: Upload | undefined,
  ): Promise<AvatarDto> {
    return this.avatars.setGroupAvatar(user.id, conversationId, required(file));
  }

  @Delete('conversations/:conversationId/avatar')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove a group avatar (admins)' })
  @ApiNoContentResponse()
  async removeGroup(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
  ): Promise<void> {
    await this.avatars.removeGroupAvatar(user.id, conversationId);
  }

  @Public()
  @Get('avatars/:file')
  @ApiOperation({ summary: 'An avatar image (URL from a profile or conversation)' })
  async file(
    @Param('file') file: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const content = await this.avatars.open(file);
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    // A new upload gets a new URL, so this one never changes.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return new StreamableFile(content.stream, {
      type: content.mimeType,
      length: content.sizeBytes,
      disposition: content.disposition,
    });
  }
}
