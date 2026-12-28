-- Video attachments (MP4, QuickTime, WebM), and the message type of messages that carry them.
-- ADD VALUE cannot run inside a transaction block together with statements that use the new
-- value; nothing here uses it.
ALTER TYPE "attachment_kind" ADD VALUE 'VIDEO';

ALTER TYPE "message_type" ADD VALUE 'VIDEO';
