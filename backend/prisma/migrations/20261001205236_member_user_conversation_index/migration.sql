-- Covering index for "my conversations", replacing (user_id): index-only membership scans.
-- Created before the old one is dropped, so lookups by user are never without an index.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "conversation_members_user_id_conversation_id_idx" ON "conversation_members"("user_id", "conversation_id");
