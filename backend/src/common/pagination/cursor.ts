import { HttpStatus } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, isUUID, Max, MaxLength, Min } from 'class-validator';

import { AppException } from '../errors/app.exception';

/**
 * Keyset (cursor) pagination.
 *
 * A cursor is the base64url-encoded JSON of the sort key of the last item returned, e.g.
 * `{"s":420}` for messages (seq) or `{"t":"2026-…","i":"0190…"}` for (timestamp, id). Clients
 * treat it as opaque. Because pages are selected by `WHERE key < cursor ORDER BY key DESC`, a
 * page costs the same at the start or the millionth row, and inserts between requests never
 * cause duplicates or gaps (unlike OFFSET).
 */
export function encodeCursor(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function decodeCursor<T>(cursor: string, isValid: (value: unknown) => value is T): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (!isValid(parsed)) {
    throw invalidCursor();
  }
  return parsed;
}

function invalidCursor(): AppException {
  return new AppException(
    HttpStatus.BAD_REQUEST,
    'INVALID_CURSOR',
    'The pagination cursor is invalid',
  );
}

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

export class PageQueryDto {
  @ApiPropertyOptional({ description: 'Opaque cursor from the previous page (`page.nextCursor`)' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_PAGE_SIZE, default: DEFAULT_PAGE_SIZE })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  limit?: number;
}

export class PageInfoDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Pass as `cursor` to get the next page',
  })
  nextCursor!: string | null;

  @ApiProperty()
  hasMore!: boolean;
}

export interface Page<T> {
  data: T[];
  page: PageInfoDto;
}

/**
 * Builds a page from `limit + 1` fetched rows: the extra row only tells whether more exist.
 */
export function toPage<Row, Item>(
  rows: Row[],
  limit: number,
  map: (row: Row) => Item,
  cursorOf: (row: Row) => Record<string, string | number>,
): Page<Item> {
  const hasMore = rows.length > limit;
  const visible = hasMore ? rows.slice(0, limit) : rows;
  const last = visible.at(-1);
  return {
    data: visible.map(map),
    page: {
      nextCursor: hasMore && last !== undefined ? encodeCursor(cursorOf(last)) : null,
      hasMore,
    },
  };
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Cursor for lists sorted by (timestamp DESC, uuid DESC). */
export interface TimeIdCursor {
  t: string;
  i: string;
}

/**
 * Cursors come from clients, so their contents are validated like any other input: a bad date or
 * id would otherwise reach the database as an invalid parameter (a 500 instead of a 400).
 */
export const isTimeIdCursor = (value: unknown): value is TimeIdCursor =>
  isRecord(value) &&
  typeof value.t === 'string' &&
  !Number.isNaN(Date.parse(value.t)) &&
  typeof value.i === 'string' &&
  isUUID(value.i, 'all');
