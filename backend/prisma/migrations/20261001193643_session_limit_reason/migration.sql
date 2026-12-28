-- Sessions revoked automatically when a new sign-in exceeds the per-user device limit.
ALTER TYPE "session_revoke_reason" ADD VALUE 'SESSION_LIMIT';
