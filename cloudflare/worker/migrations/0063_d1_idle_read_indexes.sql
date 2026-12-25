-- Idle-cron read indexes: apkg sweeps full-scanned apkg_exports every
-- hour, and the push reminder query scans push_preferences when cron
-- fan-out is enabled. Partial indexes keep both near-empty.
CREATE INDEX IF NOT EXISTS apkg_exports_ready_expiry
  ON apkg_exports(expires_at) WHERE status = 'ready';
CREATE INDEX IF NOT EXISTS apkg_exports_pending_created
  ON apkg_exports(created_at) WHERE status IN ('queued', 'building');
CREATE INDEX IF NOT EXISTS push_preferences_review_due
  ON push_preferences(due_reported_at) WHERE review_enabled = 1 AND reminder_time IS NOT NULL;
