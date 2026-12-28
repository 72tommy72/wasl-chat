import { randomUUID } from 'node:crypto';

import { Prisma, type PrismaClient } from '../../src/generated/prisma/client';
import { createTestPrisma, resetDatabase } from '../utils/database';
import {
  directKeyOf,
  insertDirectConversation,
  insertMessage,
  insertUser,
} from '../utils/factories';

/**
 * The database enforces the invariants the application relies on. These tests talk to
 * PostgreSQL directly (no services), so a missing constraint is caught even if the application
 * code happens to validate the same thing.
 */
describe('Database schema constraints (real PostgreSQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createTestPrisma();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const rejectsWith = async (operation: Promise<unknown>, pattern: RegExp): Promise<void> => {
    const error: unknown = await operation.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeDefined();
    expect(String(error instanceof Error ? error.message : error)).toMatch(pattern);
  };

  describe('users', () => {
    it('rejects duplicate emails and usernames', async () => {
      await insertUser(prisma, { email: 'mo@example.com', username: 'mohamed' });

      await rejectsWith(insertUser(prisma, { email: 'mo@example.com' }), /Unique constraint/);
      await rejectsWith(insertUser(prisma, { username: 'mohamed' }), /Unique constraint/);
    });

    it('stores emails lower-cased only, so uniqueness is case-insensitive', async () => {
      await rejectsWith(
        insertUser(prisma, { email: 'Mo@Example.com' }),
        /users_email_lowercase_chk/,
      );
    });

    it.each(['ab', 'Mohamed', 'has space', 'x'.repeat(31), 'dash-ed'])(
      'rejects username %j',
      async (username) => {
        await rejectsWith(insertUser(prisma, { username }), /users_username_format_chk|too long/);
      },
    );

    it('cannot be hard-deleted while they have messages (accounts are deactivated instead)', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);
      await insertMessage(prisma, direct.id, a.id);

      await rejectsWith(
        prisma.user.delete({ where: { id: a.id } }),
        /messages_sender_id_fkey|Foreign key/,
      );
    });
  });

  describe('user blocks', () => {
    it('forbids blocking yourself and duplicate blocks', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];

      await rejectsWith(
        prisma.userBlock.create({ data: { blockerId: a.id, blockedId: a.id } }),
        /user_blocks_not_self_chk/,
      );
      await prisma.userBlock.create({ data: { blockerId: a.id, blockedId: b.id } });
      await rejectsWith(
        prisma.userBlock.create({ data: { blockerId: a.id, blockedId: b.id } }),
        /Unique constraint/,
      );
    });
  });

  describe('conversations', () => {
    it('allows exactly one direct conversation per pair, even under concurrent creation', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => insertDirectConversation(prisma, a.id, b.id)),
      );

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(
        await prisma.conversation.count({ where: { directKey: directKeyOf(a.id, b.id) } }),
      ).toBe(1);
    });

    it('requires a direct key (and no title) for DIRECT, a title (and no key) for GROUP', async () => {
      await rejectsWith(prisma.conversation.create({ data: { type: 'DIRECT' } }), /type_shape_chk/);
      await rejectsWith(
        prisma.conversation.create({ data: { type: 'DIRECT', directKey: 'a:b', title: 'x' } }),
        /type_shape_chk/,
      );
      await rejectsWith(prisma.conversation.create({ data: { type: 'GROUP' } }), /type_shape_chk/);
      await rejectsWith(
        prisma.conversation.create({ data: { type: 'GROUP', title: '   ' } }),
        /type_shape_chk/,
      );
      await expect(
        prisma.conversation.create({ data: { type: 'GROUP', title: 'Team' } }),
      ).resolves.toMatchObject({ type: 'GROUP' });
    });

    it('bounds the disappearing-message TTL', async () => {
      await rejectsWith(
        prisma.conversation.create({ data: { type: 'GROUP', title: 'T', messageTtlSeconds: 1 } }),
        /message_ttl_range_chk/,
      );
    });

    it('keeps read receipts consistent (delivered >= read >= 0)', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);

      await rejectsWith(
        prisma.conversationMember.update({
          where: { conversationId_userId: { conversationId: direct.id, userId: a.id } },
          data: { lastReadSeq: 5, lastDeliveredSeq: 3 },
        }),
        /receipts_chk/,
      );
    });

    it('allows a user to be a member only once', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);

      await rejectsWith(
        prisma.conversationMember.create({ data: { conversationId: direct.id, userId: a.id } }),
        /Unique constraint/,
      );
    });
  });

  describe('messages', () => {
    it('assigns gap-free sequence numbers under concurrent sends', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);

      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          insertMessage(prisma, direct.id, i % 2 === 0 ? a.id : b.id, `m${String(i)}`),
        ),
      );

      const seqs = (
        await prisma.message.findMany({
          where: { conversationId: direct.id },
          orderBy: { seq: 'asc' },
          select: { seq: true },
        })
      ).map(({ seq }) => seq);
      expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      await expect(
        prisma.conversation.findUniqueOrThrow({ where: { id: direct.id } }),
      ).resolves.toMatchObject({ lastSeq: 20 });
    });

    it('rejects a duplicate seq in the same conversation', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);
      await prisma.message.create({
        data: { conversationId: direct.id, senderId: a.id, seq: 1, content: 'x' },
      });

      await rejectsWith(
        prisma.message.create({
          data: { conversationId: direct.id, senderId: b.id, seq: 1, content: 'y' },
        }),
        /Unique constraint/,
      );
    });

    it('makes client_message_id an idempotency key per sender', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);
      const clientMessageId = randomUUID();
      const base = { conversationId: direct.id, content: 'x', clientMessageId };

      await prisma.message.create({ data: { ...base, senderId: a.id, seq: 1 } });
      await rejectsWith(
        prisma.message.create({ data: { ...base, senderId: a.id, seq: 2 } }),
        /Unique constraint/,
      );
      // Another sender may use the same key (keys are scoped per sender).
      await expect(
        prisma.message.create({ data: { ...base, senderId: b.id, seq: 2 } }),
      ).resolves.toBeDefined();
    });

    it('enforces message shape rules', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);
      const base = { conversationId: direct.id, senderId: a.id };

      await rejectsWith(
        prisma.message.create({ data: { ...base, seq: 1, type: 'TEXT' } }),
        /messages_text_has_content_chk/,
      );
      await rejectsWith(
        prisma.message.create({ data: { ...base, seq: 1, content: '  ' } }),
        /messages_content_not_empty_chk/,
      );
      await rejectsWith(
        prisma.message.create({ data: { ...base, seq: 1, type: 'SYSTEM' } }),
        /messages_system_has_event_chk/,
      );
      await rejectsWith(
        prisma.message.create({ data: { ...base, seq: 0, content: 'x' } }),
        /messages_seq_positive_chk/,
      );
      // A deleted text message keeps its row (and seq) without content.
      await expect(
        prisma.message.create({ data: { ...base, seq: 1, type: 'TEXT', deletedAt: new Date() } }),
      ).resolves.toBeDefined();
    });

    it('cleans up dependents when a message is purged', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);
      const original = await insertMessage(prisma, direct.id, a.id, 'original');
      const reply = await prisma.message.update({
        where: { id: (await insertMessage(prisma, direct.id, b.id, 'reply')).id },
        data: { replyToId: original.id },
      });
      await prisma.messageReaction.create({
        data: { messageId: original.id, userId: b.id, emoji: '👍' },
      });
      await prisma.pinnedMessage.create({
        data: { messageId: original.id, conversationId: direct.id, pinnedById: b.id },
      });

      await prisma.message.delete({ where: { id: original.id } });

      await expect(
        prisma.message.findUniqueOrThrow({ where: { id: reply.id } }),
      ).resolves.toMatchObject({ replyToId: null });
      expect(await prisma.messageReaction.count()).toBe(0);
      expect(await prisma.pinnedMessage.count()).toBe(0);
    });

    it('removes members and messages with their conversation', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);
      await insertMessage(prisma, direct.id, a.id);

      await prisma.conversation.delete({ where: { id: direct.id } });

      expect(await prisma.conversationMember.count()).toBe(0);
      expect(await prisma.message.count()).toBe(0);
    });
  });

  describe('notifications, reports, attachments', () => {
    it('deduplicates notifications by dedupe key', async () => {
      const user = await insertUser(prisma);
      const data = { userId: user.id, type: 'MENTION' as const, dedupeKey: 'mention:m1:u1' };

      await prisma.notification.create({ data });
      await rejectsWith(prisma.notification.create({ data }), /Unique constraint/);
    });

    it('requires a report to target a user or a message', async () => {
      const user = await insertUser(prisma);
      await rejectsWith(
        prisma.report.create({ data: { reporterId: user.id, reason: 'spam' } }),
        /reports_has_target_chk/,
      );
    });

    it('keeps one open report per key, and no key on decided reports', async () => {
      const [reporter, target] = await Promise.all([insertUser(prisma), insertUser(prisma)]);
      const openKey = `${reporter.id}:${target.id}:-:-`;
      const file = () =>
        prisma.report.create({
          data: { reporterId: reporter.id, targetUserId: target.id, openKey },
        });
      await file();
      await rejectsWith(file(), /open_key|Unique constraint/);
      await rejectsWith(
        prisma.report.create({
          data: {
            reporterId: reporter.id,
            targetUserId: target.id,
            status: 'DISMISSED',
            resolvedAt: new Date(),
            openKey: `${openKey}:closed`,
          },
        }),
        /reports_open_key_only_open_chk/,
      );
    });

    it('rejects non-positive attachment sizes', async () => {
      const [a, b] = [await insertUser(prisma), await insertUser(prisma)];
      const direct = await insertDirectConversation(prisma, a.id, b.id);

      await rejectsWith(
        prisma.attachment.create({
          data: {
            conversationId: direct.id,
            uploaderId: a.id,
            kind: 'FILE',
            mimeType: 'application/pdf',
            fileName: 'a.pdf',
            sizeBytes: 0,
            sha256: '0'.repeat(64),
            storageKey: `k/${randomUUID()}`,
          },
        }),
        /attachments_size_positive_chk/,
      );
    });
  });

  describe('indexes', () => {
    it('can serve substring message search from the trigram index', async () => {
      const plan = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
        return tx.$queryRaw<{ 'QUERY PLAN': string }[]>`
          EXPLAIN SELECT id FROM messages WHERE content ILIKE '%meeting%'`;
      });
      expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain(
        'messages_content_trgm_idx',
      );
    });

    it('serves "latest messages of a conversation" from the (conversation_id, seq) index', async () => {
      const plan = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
        return tx.$queryRaw<{ 'QUERY PLAN': string }[]>`
          EXPLAIN SELECT id FROM messages
          WHERE conversation_id = ${randomUUID()}::uuid AND seq < 100
          ORDER BY seq DESC LIMIT 50`;
      });
      expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain(
        'messages_conversation_id_seq_key',
      );
    });

    // Performance regressions found on seeded data (docs/performance.md).
    const explain = async (query: Prisma.Sql): Promise<string> => {
      const plan = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
        return tx.$queryRaw<{ 'QUERY PLAN': string }[]>`EXPLAIN ${query}`;
      });
      return plan.map((row) => row['QUERY PLAN']).join('\n');
    };

    it('uses updated_at as an index condition for sync tokens', async () => {
      const since = new Date();
      const plan = await explain(Prisma.sql`
        SELECT id FROM messages
        WHERE conversation_id = ${randomUUID()}::uuid
          AND updated_at >= ${since}
          AND (updated_at > ${since} OR id > ${randomUUID()}::uuid)
        ORDER BY updated_at, id
        LIMIT 200`);
      expect(plan).toContain('messages_conversation_id_updated_at_idx');
      expect(plan).toMatch(/Index Cond: \(\(conversation_id = .*\) AND \(updated_at >= /);
    });

    it('can walk messages newest first for search', async () => {
      const plan = await explain(Prisma.sql`
        SELECT id FROM messages ORDER BY created_at DESC, id DESC LIMIT 21`);
      expect(plan).toMatch(/Index (Only )?Scan Backward using messages_created_at_id_idx/);
    });

    it('answers "conversations of a user" with an index-only scan', async () => {
      const plan = await explain(Prisma.sql`
        SELECT conversation_id FROM conversation_members WHERE user_id = ${randomUUID()}::uuid`);
      expect(plan).toContain(
        'Index Only Scan using conversation_members_user_id_conversation_id_idx',
      );
    });
  });
});
