import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';

import {
  decodeCursor,
  encodeCursor,
  isTimeIdCursor,
  type TimeIdCursor,
} from '../common/pagination/cursor';
import type { ConversationType, MemberRole } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MediaUrlSigner } from '../media/media-url.signer';
import type { MessageDto } from '../messages/dto/message.dto';
import { MESSAGE_SELECT, toMessageDto } from '../messages/message.mapper';
import type { SyncChangesDto, SyncStateDto } from './sync.dto';

/**
 * Changes are found by `messages.updated_at`, which the application sets when a transaction
 * writes. A transaction that started earlier can commit later, so a row may become visible with
 * an `updated_at` older than rows already handed out. Tokens therefore never move past
 * "now − 10 s" once a client is caught up: the last 10 seconds are re-sent on the next sync
 * (clients upsert by id, so repeats are harmless) and a late commit inside that window is never
 * skipped. While paging through a backlog the token follows the pages, so progress is
 * guaranteed even if more than a page of changes falls inside the window.
 */
export const SYNC_OVERLAP_MS = 10_000;
/**
 * Tokens older than this are refused (410): the client rebuilds from `/sync/state` and history
 * instead. It bounds the work one call can cause and keeps the feed within what the server is
 * committed to retain.
 */
export const SYNC_TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 200;

interface StateRow {
  conversation_id: string;
  type: ConversationType;
  role: MemberRole;
  last_seq: number;
  last_read_seq: number;
  last_delivered_seq: number;
  muted_until: Date | null;
  cleared_seq: number;
  draft: string | null;
  draft_updated_at: Date | null;
  last_activity_at: Date;
  updated_at: Date;
}

/** Per-user changes (hides, clears, drafts) returned with every page; bounded per call. */
const MAX_USER_STATE_CHANGES = 1_000;
const MIN_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Offline sync for clients that keep a local copy:
 *
 * 1. `GET /sync/state`: every conversation I am in, with the positions needed to reconcile
 *    (last seq, my read and delivery positions, mute), plus a `changesToken`. A conversation
 *    missing from this list is one I left or was removed from: drop it locally.
 * 2. `GET /sync/changes?since=<token>`: messages created or changed since the token, in all my
 *    conversations — new messages, edits, deletions (tombstones), reactions, pins, thread reply
 *    counts — oldest change first, in pages. Repeat with `nextToken` until `hasMore` is false.
 *
 * Expired disappearing messages are not reported as changes: clients drop them by `expiresAt`.
 */
@Injectable()
export class SyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly signer: MediaUrlSigner,
  ) {}

  async state(userId: string): Promise<SyncStateDto> {
    const now = new Date();
    // One join instead of a relation load: for a user in 1,500 conversations this halved the
    // response time (the relation load sent a second query with 1,500 bind parameters).
    const [memberships, unreadNotifications] = await Promise.all([
      this.prisma.$queryRaw<StateRow[]>`
        SELECT cm.conversation_id, c.type::text AS type, cm.role::text AS role, c.last_seq,
               cm.last_read_seq, cm.last_delivered_seq, cm.muted_until, cm.cleared_seq,
               cm.draft, cm.draft_updated_at, c.last_activity_at, c.updated_at
        FROM conversation_members AS cm
        JOIN conversations AS c ON c.id = cm.conversation_id
        WHERE cm.user_id = ${userId}::uuid
        ORDER BY c.last_activity_at DESC, c.id DESC`,
      this.prisma.notification.count({ where: { userId, readAt: null } }),
    ]);
    return {
      serverTime: now,
      changesToken: encodeCursor({
        t: new Date(now.getTime() - SYNC_OVERLAP_MS).toISOString(),
        i: MIN_ID,
      }),
      unreadNotifications,
      conversations: memberships.map((member) => ({
        conversationId: member.conversation_id,
        type: member.type,
        role: member.role,
        lastSeq: member.last_seq,
        lastReadSeq: member.last_read_seq,
        lastDeliveredSeq: member.last_delivered_seq,
        unreadCount: Math.max(
          0,
          member.last_seq - Math.max(member.last_read_seq, member.cleared_seq),
        ),
        mutedUntil:
          member.muted_until !== null && member.muted_until > now ? member.muted_until : null,
        clearedSeq: member.cleared_seq,
        draft: member.draft,
        draftUpdatedAt: member.draft_updated_at,
        lastActivityAt: member.last_activity_at,
        settingsUpdatedAt: member.updated_at,
      })),
    };
  }

  async changes(userId: string, since: string, limit = DEFAULT_LIMIT): Promise<SyncChangesDto> {
    const from: TimeIdCursor = decodeCursor(since, isTimeIdCursor);
    const now = new Date();
    if (Date.parse(from.t) < now.getTime() - SYNC_TOKEN_MAX_AGE_MS) {
      throw new AppException(
        HttpStatus.GONE,
        ErrorCode.SYNC_TOKEN_EXPIRED,
        'This sync token is too old; start again from GET /sync/state and reload history',
      );
    }
    // Membership is part of the query: changes can only come from my conversations.
    const rows = await this.prisma.message.findMany({
      where: {
        conversation: { members: { some: { userId } } },
        // `(updated_at, id) > (t, i)`, written so `updated_at >= t` is an index condition on
        // (conversation_id, updated_at): with only the OR, PostgreSQL scanned every message of
        // every conversation (160 ms → 42 ms for 1,500 conversations, docs/performance.md).
        updatedAt: { gte: new Date(from.t) },
        AND: [
          { OR: [{ updatedAt: { gt: new Date(from.t) } }, { id: { gt: from.i } }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          { hiddenBy: { none: { userId } } },
        ],
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      select: { ...MESSAGE_SELECT, updatedAt: true },
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    const lastKey: TimeIdCursor | undefined =
      last === undefined ? undefined : { t: last.updatedAt.toISOString(), i: last.id };
    const horizonKey: TimeIdCursor = {
      t: new Date(now.getTime() - SYNC_OVERLAP_MS).toISOString(),
      i: MIN_ID,
    };
    // A full page advances to its last change, so a large backlog always makes progress. The
    // final page stops at the overlap horizon instead, so late commits are picked up next time.
    let next = lastKey ?? from;
    if (!hasMore && compareKeys(next, horizonKey) > 0) next = maxKey(from, horizonKey);

    const sinceTime = new Date(from.t);
    const [memberships, hides] = await Promise.all([
      this.prisma.conversationMember.findMany({
        where: {
          userId,
          OR: [{ clearedSeq: { gt: 0 } }, { draftUpdatedAt: { gte: sinceTime } }],
        },
        select: {
          conversationId: true,
          clearedSeq: true,
          clearedAt: true,
          draft: true,
          draftUpdatedAt: true,
        },
      }),
      this.prisma.messageHide.findMany({
        where: { userId, hiddenAt: { gte: sinceTime } },
        orderBy: { hiddenAt: 'asc' },
        take: MAX_USER_STATE_CHANGES,
        select: { messageId: true, message: { select: { conversationId: true } } },
      }),
    ]);
    // Cleared history stays gone even when an old message is edited or reacted to later.
    const clearedSeq = new Map(memberships.map((m) => [m.conversationId, m.clearedSeq]));
    const messages: MessageDto[] = page
      .filter((row) => row.seq > (clearedSeq.get(row.conversationId) ?? 0))
      .map((row) => toMessageDto(userId, row, this.signer, now));
    return {
      messages,
      hidden: hides.map(({ messageId, message }) => ({
        conversationId: message.conversationId,
        messageId,
      })),
      cleared: memberships
        .filter((m) => m.clearedAt !== null && m.clearedAt >= sinceTime)
        .map(({ conversationId, clearedSeq: seq }) => ({ conversationId, clearedSeq: seq })),
      drafts: memberships.flatMap(({ conversationId, draft, draftUpdatedAt }) =>
        draftUpdatedAt !== null && draftUpdatedAt >= sinceTime
          ? [{ conversationId, draft, draftUpdatedAt }]
          : [],
      ),
      nextToken: encodeCursor({ t: next.t, i: next.i }),
      hasMore,
    };
  }
}

function compareKeys(a: TimeIdCursor, b: TimeIdCursor): number {
  const byTime = Date.parse(a.t) - Date.parse(b.t);
  if (byTime !== 0) return byTime;
  return a.i < b.i ? -1 : a.i > b.i ? 1 : 0;
}

function maxKey(a: TimeIdCursor, b: TimeIdCursor): TimeIdCursor {
  return compareKeys(a, b) >= 0 ? a : b;
}
