import { HttpStatus, Injectable } from '@nestjs/common';
import sharp from 'sharp';

import { AppException, ErrorCode } from '../common/errors/app.exception';

/** Decompression-bomb guard: images are refused above this many pixels (e.g. 8000 × 5000). */
export const MAX_IMAGE_PIXELS = 40_000_000;
export const THUMBNAIL_SIZE = 320;
export const AVATAR_SIZE = 512;

export interface NormalisedImage {
  /** Re-encoded bytes (never the uploaded ones). */
  data: Buffer;
  width: number;
  height: number;
}

type Input = string | Buffer;

const options = { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'error' } as const;

/**
 * Image processing with sharp (libvips).
 *
 * Every uploaded image is decoded and re-encoded. That applies the EXIF orientation, drops all
 * metadata (EXIF GPS position, camera serial numbers, embedded thumbnails, GIF comments and
 * application extensions) and guarantees the stored file is a real image of that format, not a
 * polyglot with a trailing payload. Animated GIFs stay animated (frames, delays and loop count
 * are kept).
 *
 * Decompression bombs: `limitInputPixels` bounds the decoded pixels (all frames together for an
 * animation). For GIFs the total is also checked from the header, before any frame is decoded.
 */
@Injectable()
export class ImageService {
  async normalise(input: Input, mimeType: string): Promise<NormalisedImage> {
    try {
      if (mimeType === 'image/gif') {
        const metadata = await sharp(input, options).metadata();
        const frameHeight = metadata.pageHeight ?? metadata.height;
        const frames = metadata.pages ?? 1;
        if (metadata.width * frameHeight * frames > MAX_IMAGE_PIXELS) throw tooManyPixels();
        const { data, info } = await sharp(input, { ...options, animated: true })
          .gif()
          .toBuffer({ resolveWithObject: true });
        return { data, width: info.width, height: info.pageHeight ?? frameHeight };
      }
      const pipeline = sharp(input, options).rotate();
      const encoded =
        mimeType === 'image/png'
          ? pipeline.png({ compressionLevel: 9 })
          : mimeType === 'image/webp'
            ? pipeline.webp({ quality: 85 })
            : pipeline.jpeg({ quality: 85, mozjpeg: true });
      const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
      return { data, width: info.width, height: info.height };
    } catch (error: unknown) {
      throw undecodable(error);
    }
  }

  async thumbnail(input: Input): Promise<Buffer> {
    return sharp(input, { ...options, animated: false })
      .rotate()
      .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 70 })
      .toBuffer();
  }

  /** A story photo: at most 1080 × 1920, never enlarged. */
  async story(input: Input): Promise<{ data: Buffer; width: number; height: number }> {
    try {
      const { data, info } = await sharp(input, { ...options, animated: false })
        .rotate()
        .resize(1080, 1920, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer({ resolveWithObject: true });
      return { data, width: info.width, height: info.height };
    } catch (error: unknown) {
      throw undecodable(error);
    }
  }

  /** Square avatar, centre-cropped. */
  async avatar(input: Input): Promise<Buffer> {
    try {
      return await sharp(input, { ...options, animated: false })
        .rotate()
        .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover', position: 'attention' })
        .webp({ quality: 80 })
        .toBuffer();
    } catch (error: unknown) {
      throw undecodable(error);
    }
  }
}

function tooManyPixels(): AppException {
  return new AppException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    ErrorCode.UNSUPPORTED_FILE_TYPE,
    `Images can have at most ${String(MAX_IMAGE_PIXELS / 1_000_000)} megapixels`,
  );
}

function undecodable(error: unknown): AppException {
  if (error instanceof AppException) return error;
  const message =
    typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (/pixel limit/i.test(message)) return tooManyPixels();
  return new AppException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    ErrorCode.UNSUPPORTED_FILE_TYPE,
    'The image could not be decoded',
  );
}
