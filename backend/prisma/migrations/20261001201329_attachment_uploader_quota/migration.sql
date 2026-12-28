-- CreateIndex
CREATE INDEX "attachments_uploader_id_size_bytes_idx" ON "attachments"("uploader_id", "size_bytes");
