-- Abuse reports become usable (docs/security.md): a category, group reports, and a snapshot of
-- the reported text. The table had no API before, so it is empty: plain index builds are fine.

-- CreateEnum
CREATE TYPE "report_category" AS ENUM ('SPAM', 'HARASSMENT', 'HATE', 'SEXUAL', 'VIOLENCE', 'SCAM', 'IMPERSONATION', 'OTHER');

-- AlterTable
ALTER TABLE "reports" ADD COLUMN     "category" "report_category" NOT NULL DEFAULT 'OTHER',
ADD COLUMN     "conversation_id" UUID,
ADD COLUMN     "message_content" VARCHAR(4000),
ALTER COLUMN "reason" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "reports_reporter_id_created_at_idx" ON "reports"("reporter_id", "created_at");

-- CreateIndex
CREATE INDEX "reports_target_user_id_idx" ON "reports"("target_user_id");

-- AddForeignKey
ALTER TABLE "reports" ADD CONSTRAINT "reports_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A report names a user, a message or a conversation (a message also names its sender, so the
-- report keeps a target if the message is purged later).
ALTER TABLE "reports" DROP CONSTRAINT "reports_has_target_chk";
ALTER TABLE "reports"
  ADD CONSTRAINT "reports_has_target_chk"
    CHECK ("target_user_id" IS NOT NULL OR "message_id" IS NOT NULL OR "conversation_id" IS NOT NULL),
  -- Open reports have no resolution; closed ones always record when they were closed.
  ADD CONSTRAINT "reports_resolution_chk" CHECK (("status" = 'OPEN') = ("resolved_at" IS NULL)),
  ADD CONSTRAINT "reports_not_self_chk" CHECK ("target_user_id" IS DISTINCT FROM "reporter_id");
