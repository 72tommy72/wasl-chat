import { AppException } from '../errors/app.exception';
import { decodeCursor, encodeCursor, isRecord, toPage } from './cursor';

const isSeqCursor = (value: unknown): value is { s: number } =>
  isRecord(value) && typeof value.s === 'number';

describe('cursor pagination helpers', () => {
  it('round-trips cursors as opaque base64url', () => {
    const cursor = encodeCursor({ s: 420 });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(cursor, isSeqCursor)).toEqual({ s: 420 });
  });

  it.each([
    '%%%',
    Buffer.from('not json').toString('base64url'),
    encodeCursor({ s: 'x' }),
    encodeCursor({}),
  ])('rejects malformed cursors with 400 INVALID_CURSOR (%#)', (cursor) => {
    let error: unknown;
    try {
      decodeCursor(cursor, isSeqCursor);
    } catch (caught: unknown) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).getStatus()).toBe(400);
    expect((error as AppException).code).toBe('INVALID_CURSOR');
  });

  it('uses the extra row only to detect more pages', () => {
    const rows = [{ seq: 5 }, { seq: 4 }, { seq: 3 }];

    const page = toPage(
      rows,
      2,
      (row) => row.seq,
      (row) => ({ s: row.seq }),
    );

    expect(page.data).toEqual([5, 4]);
    expect(page.page.hasMore).toBe(true);
    expect(decodeCursor(page.page.nextCursor ?? '', isSeqCursor)).toEqual({ s: 4 });
  });

  it('has no next cursor on the last page', () => {
    const page = toPage(
      [{ seq: 1 }],
      2,
      (row) => row.seq,
      (row) => ({ s: row.seq }),
    );
    expect(page.page).toEqual({ nextCursor: null, hasMore: false });
  });
});
