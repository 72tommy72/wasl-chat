-- One open report per reporter and target, enforced by the database: concurrent identical
-- reports cannot both be created (docs/security.md, "Abuse reports").

-- AlterTable
ALTER TABLE "reports" ADD COLUMN     "open_key" VARCHAR(160);

-- Backfill: the oldest open report of each reporter and target gets the key; any duplicates
-- filed before this migration stay open without one and are decided as usual.
UPDATE "reports" AS r
SET "open_key" = k."key"
FROM (
  SELECT DISTINCT ON ("key") "id", "key"
  FROM (
    SELECT "id", "created_at",
           concat_ws(':', "reporter_id"::text, coalesce("target_user_id"::text, '-'),
                     coalesce("message_id"::text, '-'), coalesce("conversation_id"::text, '-')) AS "key"
    FROM "reports"
    WHERE "status" = 'OPEN'
  ) AS open_reports
  ORDER BY "key", "created_at", "id"
) AS k
WHERE r."id" = k."id";

-- CreateIndex
CREATE UNIQUE INDEX "reports_open_key_key" ON "reports"("open_key");

-- Decided reports never hold the key, so the same report can be filed again later.
ALTER TABLE "reports"
  ADD CONSTRAINT "reports_open_key_only_open_chk" CHECK ("open_key" IS NULL OR "status" = 'OPEN');
