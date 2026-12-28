-- "Last message at" becomes "last activity at": set at creation and on every timeline entry,
-- never null, so the conversation list can paginate by (last_activity_at, id) with a keyset.
-- Renamed in place (Prisma would drop and re-add the column, losing the data).
ALTER TABLE "conversations" RENAME COLUMN "last_message_at" TO "last_activity_at";

UPDATE "conversations" SET "last_activity_at" = "created_at" WHERE "last_activity_at" IS NULL;

ALTER TABLE "conversations"
  ALTER COLUMN "last_activity_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "last_activity_at" SET NOT NULL;
