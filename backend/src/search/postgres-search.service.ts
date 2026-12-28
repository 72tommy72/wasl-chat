import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  isTimeIdCursor,
  toPage,
  type Page,
} from '../common/pagination/cursor';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import { ConversationsService } from '../conversations/conversations.service';
import type { ConversationDto } from '../conversations/dto/conversation.dto';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MediaUrlSigner } from '../media/media-url.signer';
import type { MessageDto } from '../messages/dto/message.dto';
import { MESSAGE_SELECT, toMessageDto } from '../messages/message.mapper';
import { PUBLIC_USER_SELECT, toPublicUserDto, type PublicUserDto } from '../users/dto/user.dto';
import { likePattern, SearchService, type MessageSearch } from './search.service';

/** Trigrams need three characters to use the index; shorter global queries would scan. */
const MIN_GLOBAL_QUERY = 3;
const MIN_SCOPED_QUERY = 2;
const MAX_USER_RESULTS = 20;
const MAX_CONVERSATION_RESULTS = 20;

interface Hit {
  id: string;
  created_at: Date;
}

/**
 * Substring search with `ILIKE` over `pg_trgm` GIN indexes: works for any script (Arabic
 * included) without stemming or a separate cluster. Input is matched literally (LIKE wildcards
 * escaped) and always as a bound parameter.
 */
@Injectable()
export class PostgresSearchService extends SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly conversationsService: ConversationsService,
    private readonly signer: MediaUrlSigner,
  ) {
    super();
  }

  async messages(userId: string, search: MessageSearch): Promise<Page<MessageDto>> {
    const scoped = search.conversationId !== undefined;
    assertLength(search.query, scoped ? MIN_SCOPED_QUERY : MIN_GLOBAL_QUERY);
    if (search.conversationId !== undefined) {
      await this.access.requireMember(search.conversationId, userId);
    }
    const limit = search.limit ?? DEFAULT_PAGE_SIZE;
    const after =
      search.cursor === undefined ? undefined : decodeCursor(search.cursor, isTimeIdCursor);

    // Membership is part of the query: results can only come from the caller's conversations.
    const hits = await this.prisma.$queryRaw<Hit[]>`
      SELECT m.id, m.created_at
      FROM messages AS m
      JOIN conversation_members AS cm
        ON cm.conversation_id = m.conversation_id AND cm.user_id = ${userId}::uuid
      WHERE m.content ILIKE ${likePattern(search.query, 'contains')} ESCAPE '\\'
        AND m.deleted_at IS NULL
        AND m.type <> 'SYSTEM'
        AND (m.expires_at IS NULL OR m.expires_at > now())
        AND m.seq > cm.cleared_seq
        AND NOT EXISTS (
          SELECT 1 FROM message_hides AS h
          WHERE h.user_id = ${userId}::uuid AND h.message_id = m.id
        )
        ${scoped ? Prisma.sql`AND m.conversation_id = ${search.conversationId}::uuid` : Prisma.empty}
        ${
          after === undefined
            ? Prisma.empty
            : Prisma.sql`AND (m.created_at, m.id) < (${new Date(after.t)}, ${after.i}::uuid)`
        }
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT ${limit + 1}`;

    const page = toPage(
      hits,
      limit,
      (hit) => hit.id,
      (hit) => ({ t: hit.created_at.toISOString(), i: hit.id }),
    );
    const rows = await this.prisma.message.findMany({
      where: { id: { in: page.data } },
      select: MESSAGE_SELECT,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const now = new Date();
    return {
      data: page.data.flatMap((id) => {
        const row = byId.get(id);
        return row === undefined ? [] : [toMessageDto(userId, row, this.signer, now)];
      }),
      page: page.page,
    };
  }

  /**
   * People by username prefix or display-name substring. Exact username first. Deactivated and
   * suspended accounts, and anyone with a block relation to the caller, are left out.
   */
  async users(userId: string, query: string): Promise<PublicUserDto[]> {
    assertLength(query, 2);
    const lower = query.toLowerCase();
    const ids = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT u.id
      FROM users AS u
      WHERE u.status = 'ACTIVE'
        AND u.id <> ${userId}::uuid
        AND (u.username LIKE ${likePattern(lower, 'prefix')} ESCAPE '\\'
             OR u.display_name ILIKE ${likePattern(query, 'contains')} ESCAPE '\\')
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks AS b
          WHERE (b.blocker_id = ${userId}::uuid AND b.blocked_id = u.id)
             OR (b.blocker_id = u.id AND b.blocked_id = ${userId}::uuid))
      ORDER BY (u.username = ${lower}) DESC,
               similarity(u.display_name, ${query}) DESC,
               u.username
      LIMIT ${MAX_USER_RESULTS}`;
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids.map(({ id }) => id) } },
      select: PUBLIC_USER_SELECT,
    });
    const byId = new Map(users.map((user) => [user.id, user]));
    return ids.flatMap(({ id }) => {
      const user = byId.get(id);
      // Search reaches strangers: activity (last seen) is never part of a result.
      return user === undefined ? [] : [toPublicUserDto(user, { hideLastSeen: true })];
    });
  }

  /** My conversations: groups by title, direct conversations by the other person's name. */
  async conversations(userId: string, query: string): Promise<ConversationDto[]> {
    assertLength(query, 2);
    const pattern = likePattern(query, 'contains');
    // Two branches instead of one join: groups match on their title; direct conversations on
    // the other person, whose id is part of direct_key (no member join, which also visited
    // every group's members). See docs/performance.md.
    const ids = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM (
        SELECT c.id, c.last_activity_at
        FROM conversation_members AS me
        JOIN conversations AS c ON c.id = me.conversation_id
        WHERE me.user_id = ${userId}::uuid
          AND c.type = 'GROUP'
          AND c.title ILIKE ${pattern} ESCAPE '\\'
        UNION ALL
        SELECT c.id, c.last_activity_at
        FROM conversation_members AS me
        JOIN conversations AS c ON c.id = me.conversation_id AND c.type = 'DIRECT'
        JOIN users AS pu ON pu.id = (
          CASE WHEN split_part(c.direct_key, ':', 1) = ${userId}
               THEN split_part(c.direct_key, ':', 2)
               ELSE split_part(c.direct_key, ':', 1) END
        )::uuid
        WHERE me.user_id = ${userId}::uuid
          AND pu.status <> 'DEACTIVATED'
          AND (pu.username ILIKE ${pattern} ESCAPE '\\' OR pu.display_name ILIKE ${pattern} ESCAPE '\\')
      ) AS found
      ORDER BY last_activity_at DESC, id DESC
      LIMIT ${MAX_CONVERSATION_RESULTS}`;
    return this.conversationsService.summaries(
      userId,
      ids.map(({ id }) => id),
    );
  }
}

function assertLength(query: string, minimum: number): void {
  if (Array.from(query).length < minimum) {
    throw new AppException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.QUERY_TOO_SHORT,
      `Search for at least ${String(minimum)} characters`,
    );
  }
}
