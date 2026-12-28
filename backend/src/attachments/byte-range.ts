import type { ByteRange } from '../storage/storage.service';

/**
 * Parses a `Range` header (RFC 9110 §14) against an object of `size` bytes:
 * - `null`: serve the whole object (no header, another unit, or several ranges, which the
 *   standard lets a server ignore);
 * - `'unsatisfiable'`: answer 416;
 * - otherwise the single inclusive range to serve, clamped to the object.
 *
 * Supported forms: `bytes=0-499`, `bytes=500-` (from 500 to the end), `bytes=-500` (the last 500).
 */
export function parseRange(
  header: string | undefined,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  if (header === undefined) return null;
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (match === null) return null;
  const [, first = '', last = ''] = match;
  if (first === '' && last === '') return null;
  if (size === 0) return 'unsatisfiable';

  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (!Number.isSafeInteger(start) || start >= size || end < start) return 'unsatisfiable';
  return { start, end };
}

/** True if an `If-Range` header allows a partial response for an object with `etag`. */
export function ifRangeAllows(ifRange: string | undefined, etag: string): boolean {
  // Only strong entity tags can validate a range; dates are not used (objects never change).
  return ifRange === undefined || ifRange.trim() === etag;
}

/** True if `If-None-Match` already names `etag` (the client's copy is current). */
export function noneMatch(ifNoneMatch: string | undefined, etag: string): boolean {
  if (ifNoneMatch === undefined) return false;
  return ifNoneMatch
    .split(',')
    .map((tag) => tag.trim().replace(/^W\//, ''))
    .some((tag) => tag === '*' || tag === etag);
}
