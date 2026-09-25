-- 0009_support_ticket_threads.sql — ownership, thread revisions, and soft deletion.
-- Guest tickets keep an access-token hash; the raw token is returned to the
-- filer and never stored. Thread ids/version make status replies deterministic
-- and let the realtime hub notify the owner after an admin update.

ALTER TABLE support_tickets ADD COLUMN thread_id TEXT;
ALTER TABLE support_tickets ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE support_tickets ADD COLUMN access_token_hash TEXT;
ALTER TABLE support_tickets ADD COLUMN deleted_at INTEGER;

UPDATE support_tickets
SET thread_id = CASE
  WHEN json_valid(context) THEN COALESCE(json_extract(context, '$.threadId'), id)
  ELSE id
END
WHERE thread_id IS NULL;

CREATE INDEX IF NOT EXISTS support_tickets_thread ON support_tickets(thread_id, created_at);
CREATE INDEX IF NOT EXISTS support_tickets_owner_thread ON support_tickets(user_id, thread_id, created_at);
CREATE INDEX IF NOT EXISTS support_tickets_token ON support_tickets(access_token_hash) WHERE access_token_hash IS NOT NULL;
