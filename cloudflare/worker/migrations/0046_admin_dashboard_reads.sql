-- Indexes for the admin dashboard's hot reads (see src/admin-reads.ts).
--
-- The content list orders by updated_at DESC, optionally filtered by
-- status; neither shape had an index (only cohort/creator composites), so
-- every page sorted the whole catalog. The pair below covers the
-- status-filtered page and the all-status page.
CREATE INDEX IF NOT EXISTS content_objects_status_updated
  ON content_objects(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS content_objects_updated
  ON content_objects(updated_at DESC);

-- Stats/badges ticket counts filter on deleted_at + status and take
-- MIN(updated_at) over the active set; the existing (status, created_at)
-- index cannot answer the deleted_at predicate or the MIN.
CREATE INDEX IF NOT EXISTS support_tickets_status_deleted_updated
  ON support_tickets(status, deleted_at, updated_at);

-- Stats live-session count: revoked_at IS NULL AND expires_at > now. The
-- partial index holds only live sessions, keyed by expiry.
CREATE INDEX IF NOT EXISTS sessions_live_expiry
  ON sessions(expires_at) WHERE revoked_at IS NULL;

-- Audit list filtered by action, newest first (and its JOIN-free total).
CREATE INDEX IF NOT EXISTS admin_audit_action_recent
  ON admin_audit(action, created_at DESC);
