-- Per-user message state: drafts synced across devices, "clear chat" (cleared_seq), "delete for
-- me" (message_hides), and the read receipts privacy setting. Columns with constant defaults
-- are metadata-only changes in PostgreSQL 11+ (no table rewrite).

-- AlterTable
ALTER TABLE "conversation_members" ADD COLUMN     "cleared_at" TIMESTAMPTZ(3),
ADD COLUMN     "cleared_seq" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "draft" VARCHAR(4000),
ADD COLUMN     "draft_updated_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "read_receipts" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "message_hides" (
    "user_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "hidden_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_hides_pkey" PRIMARY KEY ("user_id","message_id")
);

-- CreateIndex
CREATE INDEX "message_hides_user_id_hidden_at_idx" ON "message_hides"("user_id", "hidden_at");

-- CreateIndex
CREATE INDEX "message_hides_message_id_idx" ON "message_hides"("message_id");

-- AddForeignKey
ALTER TABLE "message_hides" ADD CONSTRAINT "message_hides_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_hides" ADD CONSTRAINT "message_hides_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "conversation_members"
  ADD CONSTRAINT "conversation_members_cleared_seq_chk" CHECK ("cleared_seq" >= 0),
  -- An empty draft is stored as NULL.
  ADD CONSTRAINT "conversation_members_draft_not_empty_chk" CHECK ("draft" IS NULL OR char_length("draft") > 0);
