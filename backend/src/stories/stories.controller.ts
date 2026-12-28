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
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import type { UploadedFile as Upload } from '../attachments/attachments.service';
import { uploadOptions } from '../attachments/upload';
import { UploadCleanupInterceptor } from '../attachments/upload-cleanup';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, Public } from '../auth/decorators/auth.decorators';
import { RequestValidationException } from '../common/errors/app.exception';
import { byUser, HOUR, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import { CreatePhotoStoryDto, CreateTextStoryDto, StoryDto, StoryGroupDto, StoryViewerDto } from './stories.dto';
import { MAX_STORY_PHOTO_BYTES, StoriesService } from './stories.service';

const CREATE_LIMIT = { name: 'stories:create:user', limit: 30, windowSeconds: HOUR, key: byUser };

@ApiTags('stories')
@Controller('stories')
export class StoriesController {
  constructor(private readonly stories: StoriesService) {}

  @Get()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Active stories of mine and of the people I share a chat with' })
  @ApiOkResponse({ type: [StoryGroupDto] })
  async feed(@CurrentUser() user: AuthUser): Promise<StoryGroupDto[]> {
    return this.stories.feed(user.id);
  }

  @Post('text')
  @ApiBearerAuth()
  @RateLimit(CREATE_LIMIT)
  @ApiOperation({ summary: 'Post a text story (visible for 24 hours)' })
  @ApiCreatedResponse({ type: StoryDto })
  async createText(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateTextStoryDto,
  ): Promise<StoryDto> {
    return this.stories.createText(user.id, dto.text);
  }

  @Post('photo')
  @ApiBearerAuth()
  @RateLimit(CREATE_LIMIT)
  @UseInterceptors(
    FileInterceptor('file', uploadOptions(MAX_STORY_PHOTO_BYTES, 1)),
    UploadCleanupInterceptor,
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary' },
        caption: { type: 'string', maxLength: 280 },
      },
    },
  })
  @ApiOperation({ summary: 'Post a photo story (JPEG, PNG, GIF or WebP, up to 10 MB)' })
  @ApiCreatedResponse({ type: StoryDto })
  async createPhoto(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Upload | undefined,
    @Body() dto: CreatePhotoStoryDto,
  ): Promise<StoryDto> {
    if (file === undefined) {
      throw new RequestValidationException([
        { field: 'file', rule: 'isDefined', message: 'A multipart field "file" is required' },
      ]);
    }
    return this.stories.createPhoto(user.id, file, dto.caption);
  }

  @Post(':storyId/view')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Mark a story as seen' })
  @ApiNoContentResponse()
  async view(
    @CurrentUser() user: AuthUser,
    @Param('storyId', new ParseUUIDPipe()) storyId: string,
  ): Promise<void> {
    await this.stories.markViewed(user.id, storyId);
  }

  @Get(':storyId/viewers')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Who saw my story' })
  @ApiOkResponse({ type: [StoryViewerDto] })
  async viewers(
    @CurrentUser() user: AuthUser,
    @Param('storyId', new ParseUUIDPipe()) storyId: string,
  ): Promise<StoryViewerDto[]> {
    return this.stories.viewers(user.id, storyId);
  }

  @Delete(':storyId')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete my story' })
  @ApiNoContentResponse()
  async remove(
    @CurrentUser() user: AuthUser,
    @Param('storyId', new ParseUUIDPipe()) storyId: string,
  ): Promise<void> {
    await this.stories.delete(user.id, storyId);
  }

  @Public()
  @Get(':storyId/media')
  @ApiOperation({ summary: 'A story photo (signed URL from the feed)' })
  async media(
    @Param('storyId', new ParseUUIDPipe()) storyId: string,
    @Query('exp') exp: unknown,
    @Query('sig') sig: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const content = await this.stories.openMedia(storyId, exp, sig);
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return new StreamableFile(content.stream, {
      type: content.mimeType,
      length: content.sizeBytes,
      disposition: content.disposition,
    });
  }
}
