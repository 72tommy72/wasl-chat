import { pipeline } from 'node:stream/promises';

import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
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
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, Public } from '../auth/decorators/auth.decorators';
import {
  AppException,
  ErrorCode,
  RequestValidationException,
} from '../common/errors/app.exception';
import { byUser, MINUTE, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsOptional } from 'class-validator';

import { PageQueryDto, type Page } from '../common/pagination/cursor';
import { AttachmentKind } from '../generated/prisma/client';
import { AttachmentDto, SharedMediaDto } from '../messages/dto/message.dto';
import { MAX_POSTER_BYTES, MAX_UPLOAD_BYTES } from './attachment.policy';
import { MULTIPART_FILE_BODY, uploadOptions } from './upload';
import { UploadCleanupInterceptor } from './upload-cleanup';
import type { ByteRange, StoredObject } from '../storage/storage.service';
import {
  AttachmentsService,
  type DownloadTarget,
  type UploadedFile as Upload,
} from './attachments.service';
import { ifRangeAllows, noneMatch, parseRange } from './byte-range';

@ApiTags('attachments')
export class ListSharedQueryDto extends PageQueryDto {
  @ApiPropertyOptional({
    enum: AttachmentKind,
    isArray: true,
    description: 'One or more kinds, comma-separated (e.g. IMAGE,VIDEO)',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.split(',').filter((part) => part !== '') : value,
  )
  @IsArray()
  @ArrayMaxSize(4)
  @IsIn(Object.values(AttachmentKind), { each: true })
  kind?: AttachmentKind[];
}

@Controller()
export class AttachmentsController {
  constructor(private readonly attachments: AttachmentsService) {}

  @Post('conversations/:conversationId/attachments')
  @ApiBearerAuth()
  @RateLimit({ name: 'attachments:upload:user', limit: 30, windowSeconds: MINUTE, key: byUser })
  @UseInterceptors(
    FileInterceptor('file', uploadOptions(MAX_UPLOAD_BYTES)),
    UploadCleanupInterceptor,
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody(MULTIPART_FILE_BODY)
  @ApiOperation({
    summary: 'Upload a file to attach to a message',
    description:
      'Images (JPEG, PNG, GIF, WebP) up to 10 MB, audio (MP3, M4A, OGG, WAV, WebM) and files ' +
      '(PDF, Office, ZIP, text) up to 25 MB, videos (MP4, MOV, WebM) up to 100 MB. The type is ' +
      'detected from the content; audio and video get their duration and size. Send the ' +
      'returned id in `attachmentIds` of a message within 24 hours.',
  })
  @ApiCreatedResponse({ type: AttachmentDto })
  async upload(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @UploadedFile() file: Upload | undefined,
  ): Promise<AttachmentDto> {
    if (file === undefined) {
      throw new RequestValidationException([
        { field: 'file', rule: 'isDefined', message: 'A multipart field "file" is required' },
      ]);
    }
    return this.attachments.upload(user.id, conversationId, file);
  }

  @Put('attachments/:attachmentId/thumbnail')
  @ApiBearerAuth()
  @RateLimit({ name: 'attachments:upload:user', limit: 30, windowSeconds: MINUTE, key: byUser })
  @UseInterceptors(
    FileInterceptor('file', uploadOptions(MAX_POSTER_BYTES)),
    UploadCleanupInterceptor,
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody(MULTIPART_FILE_BODY)
  @ApiOperation({
    summary: 'Set the poster image of an unsent video upload',
    description:
      'An image (JPEG, PNG, WebP, GIF) up to 10 MB, typically a frame the client rendered. It is ' +
      're-encoded into the thumbnail shown before the video plays.',
  })
  @ApiOkResponse({ type: AttachmentDto })
  async setPoster(
    @CurrentUser() user: AuthUser,
    @Param('attachmentId', new ParseUUIDPipe()) attachmentId: string,
    @UploadedFile() file: Upload | undefined,
  ): Promise<AttachmentDto> {
    if (file === undefined) {
      throw new RequestValidationException([
        { field: 'file', rule: 'isDefined', message: 'A multipart field "file" is required' },
      ]);
    }
    return this.attachments.setPoster(user.id, attachmentId, file);
  }

  @Get('conversations/:conversationId/attachments')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Media, audio and files shared in a conversation (newest first)' })
  async listShared(
    @CurrentUser() user: AuthUser,
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Query() query: ListSharedQueryDto,
  ): Promise<Page<SharedMediaDto>> {
    return this.attachments.listShared(user.id, conversationId, query, query.limit);
  }

  @Get('attachments/:attachmentId')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Attachment metadata with fresh download URLs' })
  @ApiOkResponse({ type: AttachmentDto })
  async get(
    @CurrentUser() user: AuthUser,
    @Param('attachmentId', new ParseUUIDPipe()) attachmentId: string,
  ): Promise<AttachmentDto> {
    return this.attachments.get(user.id, attachmentId);
  }

  @Delete('attachments/:attachmentId')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Discard an upload that was not sent yet' })
  @ApiNoContentResponse()
  async discard(
    @CurrentUser() user: AuthUser,
    @Param('attachmentId', new ParseUUIDPipe()) attachmentId: string,
  ): Promise<void> {
    await this.attachments.discard(user.id, attachmentId);
  }

  @Public()
  @Get('attachments/:attachmentId/content')
  @ApiOperation({
    summary: 'Download (signed URL from a message or attachment response)',
    description:
      'Supports single byte ranges (`Range: bytes=…`, answered with 206) for seeking in audio ' +
      'and video, and `If-None-Match` with the strong `ETag` (304).',
  })
  async content(
    @Param('attachmentId', new ParseUUIDPipe()) attachmentId: string,
    @Query('exp') exp: unknown,
    @Query('sig') sig: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const target = await this.attachments.signedDownload(attachmentId, 'content', exp, sig);
    await sendDownload(req, res, target, (range) => this.attachments.openDownload(target, range));
  }

  @Public()
  @Get('attachments/:attachmentId/thumbnail')
  @ApiOperation({ summary: 'Image or video thumbnail (signed URL)' })
  async thumbnail(
    @Param('attachmentId', new ParseUUIDPipe()) attachmentId: string,
    @Query('exp') exp: unknown,
    @Query('sig') sig: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const target = await this.attachments.signedDownload(attachmentId, 'thumbnail', exp, sig);
    await sendDownload(req, res, target, (range) => this.attachments.openDownload(target, range));
  }
}

const single = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/**
 * User-supplied bytes are served so that a browser can never interpret them as a page: the
 * detected type, `nosniff`, a sandboxing CSP, and `attachment` for anything but media.
 * Cross-origin embedding is allowed (the signed URL is the permission), caching is private.
 */
function setSafeHeaders(res: Response): void {
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'private, max-age=3600');
}

/**
 * Writes a download: conditional request (`If-None-Match` → 304), optional single byte range
 * (206, or 416 when it cannot be satisfied; `If-Range` with another validator gets the whole
 * file), then the bytes. The response is written here rather than by Nest, which would reset
 * the status code to 200.
 */
export async function sendDownload(
  req: Request,
  res: Response,
  target: DownloadTarget,
  open: (range?: ByteRange) => Promise<StoredObject>,
): Promise<void> {
  setSafeHeaders(res);
  if (target.etag !== null) res.setHeader('ETag', target.etag);
  if (target.sizeBytes !== null) res.setHeader('Accept-Ranges', 'bytes');

  if (target.etag !== null && noneMatch(req.headers['if-none-match'], target.etag)) {
    res.status(HttpStatus.NOT_MODIFIED).end();
    return;
  }

  let range: ByteRange | null = null;
  if (
    target.sizeBytes !== null &&
    (target.etag === null || ifRangeAllows(single(req.headers['if-range']), target.etag))
  ) {
    const parsed = parseRange(req.headers.range, target.sizeBytes);
    if (parsed === 'unsatisfiable') {
      res.setHeader('Content-Range', `bytes */${String(target.sizeBytes)}`);
      throw new AppException(
        HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE,
        ErrorCode.RANGE_NOT_SATISFIABLE,
        'The requested range is outside the file',
      );
    }
    range = parsed;
  }

  const object = await open(range ?? undefined);
  res.status(range === null ? HttpStatus.OK : HttpStatus.PARTIAL_CONTENT);
  if (range !== null && target.sizeBytes !== null) {
    res.setHeader(
      'Content-Range',
      `bytes ${String(range.start)}-${String(range.end)}/${String(target.sizeBytes)}`,
    );
  }
  res.setHeader('Content-Type', target.mimeType);
  res.setHeader('Content-Length', String(object.sizeBytes));
  res.setHeader('Content-Disposition', target.disposition);
  try {
    await pipeline(object.stream, res);
  } catch {
    // The client went away mid-download (or storage failed after the headers were sent): there
    // is no way to report it in this response; `pipeline` has destroyed both streams.
  }
}
