-- Message search walks recent messages newest first (docs/performance.md).
-- CONCURRENTLY: no write lock on a large table. It cannot run inside a transaction, so this
-- migration holds this single statement only (Prisma runs a one-statement file on its own).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "messages_created_at_id_idx" ON "messages"("created_at", "id");
