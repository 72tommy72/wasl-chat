-- Synthetic dataset for performance work (EXPLAIN, load tests). Never run against real data:
-- perf/seed.sh refuses any database whose name does not end in "_perf".
--
-- Shape (defaults; override with psql -v):
--   users          :users          (perf_u1 … perf_uN, all with the same password)
--   groups         :groups         20–219 members each; perf_u1 ("heavy") is in every group
--   direct chats   :directs        perf_u1 has :heavy_directs of them
--   messages       :group_msgs per group, :direct_msgs per direct chat, spread over 90 days
--   plus reactions (5 % of messages), attachments, notifications, blocks and pins.
--
-- Usage: psql -v password_hash='…' -f perf/seed.sql   (see perf/seed.sh)

\set ON_ERROR_STOP on
\if :{?users}          \else \set users 20000          \endif
\if :{?groups}         \else \set groups 500           \endif
\if :{?directs}        \else \set directs 40000        \endif
\if :{?heavy_directs}  \else \set heavy_directs 1000   \endif
\if :{?group_msgs}     \else \set group_msgs 1000      \endif
\if :{?direct_msgs}    \else \set direct_msgs 15       \endif

SELECT setseed(0.42);

-- Time-ordered UUIDs like the application's (UUIDv7: 48-bit millisecond timestamp, version 7).
CREATE OR REPLACE FUNCTION pg_temp.uuid_v7(ts timestamptz) RETURNS uuid AS $$
  SELECT encode(
    set_bit(set_bit(
      overlay(uuid_send(gen_random_uuid())
              PLACING substring(int8send((extract(epoch FROM ts) * 1000)::bigint) FROM 3)
              FROM 1 FOR 6),
      52, 1), 53, 1),
    'hex')::uuid;
$$ LANGUAGE sql VOLATILE;

CREATE TEMP TABLE words(w text);
INSERT INTO words
SELECT unnest(string_to_array(
  'hello thanks meeting tomorrow today project deadline review deploy release backend frontend '
  'database index query cache redis socket message group call later sure okay great awesome '
  'please check this link file photo invoice budget report design mockup sprint ticket bug fix '
  'merge branch staging production incident alert lunch coffee weekend travel flight hotel '
  'birthday party family football match score goal team coach music movie series book chapter '
  'مرحبا شكرا اجتماع بكرة النهارده مشروع تسليم مراجعة نشر نسخة قاعدة بيانات رسالة مجموعة '
  'مكالمة تمام ممتاز لو سمحت الملف الصورة الفاتورة الميزانية التقرير التصميم المشكلة الحل '
  'الغدا القهوة الأسبوع السفر الطيارة الفندق عيد ميلاد العيلة الماتش الفريق المدرب الأغنية الفيلم',
  ' '));
CREATE TEMP TABLE vocab AS SELECT array_agg(w) AS words, count(*)::int AS size FROM words;

-- Lookups by number keep the generators simple.
CREATE TEMP TABLE perf_users(n int PRIMARY KEY, id uuid NOT NULL);
INSERT INTO perf_users
SELECT n, pg_temp.uuid_v7(now() - interval '200 days' + n * interval '1 second')
FROM generate_series(1, :users) AS n;

INSERT INTO users (id, email, username, display_name, password_hash, status, email_verified_at,
                   last_seen_at, created_at, updated_at)
SELECT id, 'perf_u' || n || '@example.test', 'perf_u' || n,
       initcap((SELECT v.words[1 + (perf_users.n * 7) % v.size] || ' ' || v.words[1 + (perf_users.n * 13) % v.size]
                FROM vocab v)) || ' ' || perf_users.n,
       :'password_hash', 'ACTIVE', now() - interval '200 days',
       now() - (random() * interval '30 days'), now() - interval '200 days', now()
FROM perf_users;

-- ─── Groups ─────────────────────────────────────────────────────────────────────────────
CREATE TEMP TABLE perf_groups(g int PRIMARY KEY, id uuid NOT NULL, size int NOT NULL);
INSERT INTO perf_groups
SELECT g, pg_temp.uuid_v7(now() - interval '120 days' + g * interval '1 minute'), 20 + (g * 37) % 200
FROM generate_series(1, :groups) AS g;

INSERT INTO conversations (id, type, title, description, created_by_id, created_at, updated_at,
                           last_activity_at)
SELECT pg.id, 'GROUP', 'Group ' || pg.g || ' ' || (SELECT v.words[1 + pg.g % v.size] FROM vocab v),
       NULL, (SELECT id FROM perf_users WHERE n = 1), now() - interval '120 days',
       now() - interval '120 days', now() - interval '120 days'
FROM perf_groups pg;

-- Member k of group g: user 1 (the owner) plus a deterministic spread of other users.
CREATE TEMP TABLE perf_group_members AS
SELECT pg.g, pg.id AS conversation_id, k,
       CASE WHEN k = 0 THEN 1 ELSE 2 + ((pg.g::bigint * 7919 + k * 104729) % (:users - 1)) END AS user_n
FROM perf_groups pg, LATERAL generate_series(0, pg.size - 1) AS k;
DELETE FROM perf_group_members a USING perf_group_members b
WHERE a.g = b.g AND a.user_n = b.user_n AND a.k > b.k;

INSERT INTO conversation_members (conversation_id, user_id, role, joined_at)
SELECT m.conversation_id, u.id,
       CASE WHEN m.k = 0 THEN 'OWNER'::member_role WHEN m.k < 3 THEN 'ADMIN' ELSE 'MEMBER' END,
       now() - interval '120 days'
FROM perf_group_members m JOIN perf_users u ON u.n = m.user_n;

-- ─── Direct conversations ───────────────────────────────────────────────────────────────
CREATE TEMP TABLE perf_direct_pairs AS
SELECT DISTINCT ON (least(a, b), greatest(a, b)) least(a, b) AS a, greatest(a, b) AS b
FROM (
  SELECT CASE WHEN d <= :heavy_directs THEN 1 ELSE 2 + (d::bigint * 7907) % (:users - 1) END AS a,
         2 + ((d::bigint * 15485863) % (:users - 1)) AS b
  FROM generate_series(1, :directs) AS d
) pairs
WHERE a <> b;

CREATE TEMP TABLE perf_directs AS
SELECT row_number() OVER () AS d, pg_temp.uuid_v7(now() - interval '100 days') AS id,
       ua.id AS a_id, ub.id AS b_id
FROM perf_direct_pairs p JOIN perf_users ua ON ua.n = p.a JOIN perf_users ub ON ub.n = p.b;

INSERT INTO conversations (id, type, direct_key, created_by_id, created_at, updated_at,
                           last_activity_at)
SELECT id, 'DIRECT',
       CASE WHEN a_id < b_id THEN a_id || ':' || b_id ELSE b_id || ':' || a_id END,
       a_id, now() - interval '100 days', now() - interval '100 days', now() - interval '100 days'
FROM perf_directs;

INSERT INTO conversation_members (conversation_id, user_id, joined_at)
SELECT id, a_id, now() - interval '100 days' FROM perf_directs
UNION ALL
SELECT id, b_id, now() - interval '100 days' FROM perf_directs;

-- ─── Messages ───────────────────────────────────────────────────────────────────────────
-- The trigram index is built once afterwards: maintaining it row by row is much slower.
DROP INDEX IF EXISTS messages_content_trgm_idx;

CREATE TEMP TABLE perf_conv_members AS
SELECT conversation_id, array_agg(user_id ORDER BY user_id) AS members
FROM conversation_members GROUP BY conversation_id;

INSERT INTO messages (id, conversation_id, seq, sender_id, type, content, client_message_id,
                      created_at, updated_at)
SELECT pg_temp.uuid_v7(t), c.id, s,
       cm.members[1 + (s * 31 + length(c.id::text)) % cardinality(cm.members)],
       'TEXT',
       (SELECT string_agg(v.words[1 + floor(random() * v.size)::int], ' ')
          FROM vocab v, generate_series(1, 3 + (s % 12)) WHERE c.id IS NOT NULL),
       gen_random_uuid(), t, t
FROM conversations c
JOIN perf_conv_members cm ON cm.conversation_id = c.id
CROSS JOIN LATERAL generate_series(1, CASE WHEN c.type = 'GROUP' THEN :group_msgs ELSE :direct_msgs END) AS s
CROSS JOIN LATERAL (
  SELECT now() - interval '90 days'
         + (s::float / CASE WHEN c.type = 'GROUP' THEN :group_msgs ELSE :direct_msgs END)
           * interval '90 days'
         - random() * interval '1 hour' AS t
) ts;

UPDATE conversations c
SET last_seq = m.max_seq, last_activity_at = m.last_at
FROM (SELECT conversation_id, max(seq) AS max_seq, max(created_at) AS last_at
      FROM messages GROUP BY conversation_id) m
WHERE m.conversation_id = c.id;

-- Most members are nearly caught up; some lag behind (unread counts).
UPDATE conversation_members cm
SET last_delivered_seq = c.last_seq,
    last_read_seq = greatest(0, c.last_seq - (random() * random() * 40)::int),
    last_read_at = now() - random() * interval '3 days'
FROM conversations c
WHERE c.id = cm.conversation_id;

-- ─── Reactions, pins, attachments, notifications, blocks ───────────────────────────────
INSERT INTO message_reactions (message_id, user_id, emoji, created_at)
SELECT DISTINCT ON (m.id, cm.members[1 + r % cardinality(cm.members)], e.emoji)
       m.id, cm.members[1 + r % cardinality(cm.members)], e.emoji, m.created_at + interval '1 minute'
FROM messages m
JOIN perf_conv_members cm ON cm.conversation_id = m.conversation_id
CROSS JOIN LATERAL generate_series(1, 1 + m.seq % 3) AS r
CROSS JOIN LATERAL (SELECT (ARRAY['👍', '❤️', '😂', '🎉', '🙏'])[1 + (m.seq + r) % 5] AS emoji) e
WHERE m.seq % 20 = 0;

INSERT INTO pinned_messages (message_id, conversation_id, pinned_by_id, pinned_at)
SELECT m.id, m.conversation_id, (SELECT id FROM perf_users WHERE n = 1), m.created_at
FROM messages m JOIN conversations c ON c.id = m.conversation_id
WHERE c.type = 'GROUP' AND m.seq % 250 = 0;

INSERT INTO attachments (id, conversation_id, uploader_id, message_id, kind, mime_type, file_name,
                         size_bytes, sha256, storage_key, created_at)
SELECT pg_temp.uuid_v7(m.created_at), m.conversation_id, m.sender_id, m.id, 'FILE',
       'application/pdf', 'document-' || m.seq || '.pdf', 50000 + (m.seq * 7919) % 2000000,
       repeat('0', 64), 'attachments/perf/' || m.id, m.created_at
FROM messages m
WHERE m.seq % 25 = 0;

INSERT INTO notifications (id, user_id, type, actor_id, conversation_id, message_id, dedupe_key,
                           read_at, created_at)
SELECT pg_temp.uuid_v7(m.created_at), cm.user_id, 'MENTION', m.sender_id, m.conversation_id, m.id,
       'mention:' || m.id || ':' || cm.user_id,
       CASE WHEN m.seq % 3 = 0 THEN NULL ELSE m.created_at + interval '1 hour' END, m.created_at
FROM messages m
JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id <> m.sender_id
JOIN conversations c ON c.id = m.conversation_id AND c.type = 'GROUP'
WHERE m.seq % 50 = 0 AND (cm.user_id = (SELECT id FROM perf_users WHERE n = 1) OR random() < 0.05);

INSERT INTO user_blocks (blocker_id, blocked_id, created_at)
SELECT DISTINCT ua.id, ub.id, now() - interval '10 days'
FROM generate_series(1, 2000) AS i
JOIN perf_users ua ON ua.n = 2 + (i::bigint * 104729) % (:users - 1)
JOIN perf_users ub ON ub.n = 2 + (i::bigint * 1299709) % (:users - 1)
WHERE ua.id <> ub.id
ON CONFLICT DO NOTHING;

CREATE INDEX messages_content_trgm_idx ON messages USING GIN (content gin_trgm_ops);

ANALYZE users, conversations, conversation_members, messages, message_reactions, pinned_messages,
        attachments, notifications, user_blocks;

SELECT 'users' AS what, count(*) FROM users
UNION ALL SELECT 'conversations', count(*) FROM conversations
UNION ALL SELECT 'memberships', count(*) FROM conversation_members
UNION ALL SELECT 'messages', count(*) FROM messages
UNION ALL SELECT 'reactions', count(*) FROM message_reactions
UNION ALL SELECT 'attachments', count(*) FROM attachments
UNION ALL SELECT 'notifications', count(*) FROM notifications
UNION ALL SELECT 'heavy user memberships', count(*) FROM conversation_members
  WHERE user_id = (SELECT id FROM users WHERE username = 'perf_u1');
