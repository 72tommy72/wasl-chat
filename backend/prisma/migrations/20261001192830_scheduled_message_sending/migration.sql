-- Scheduled message dispatch claims a row (PENDING -> SENDING) before sending it, so a crash
-- between claim and send leaves a visible, recoverable state instead of a lost message.
ALTER TYPE "scheduled_message_status" ADD VALUE 'SENDING';
