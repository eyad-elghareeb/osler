-- 0013_content_uploads.sql - track in-flight R2 multipart uploads so staged
-- bytes are bound to what the client declared and abandoned uploads can be
-- swept. Without this, a crashed browser tab (or a buggy client looping
-- init) leaves staged parts billed in R2 forever: the Workers R2 API exposes
-- no listMultipartUploads, so untracked in-flight uploads are invisible to
-- any cleanup. Rows are deleted on complete/abort; the cron sweep in
-- cleanupStale aborts whatever is older than UPLOAD_EXPIRY_MS (24h).
CREATE TABLE IF NOT EXISTS content_uploads (
  upload_id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  admin_user_id TEXT NOT NULL,
  declared_size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  touched_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS content_uploads_sweep ON content_uploads(touched_at);
CREATE INDEX IF NOT EXISTS content_uploads_admin ON content_uploads(admin_user_id);
-- Per-part sizes as the server observed them (request body lengths, not
-- client claims), keyed so part retries upsert idempotently instead of
-- double-counting. Complete validates the R2 floor rule (every non-final
-- part >= 5 MB, non-final parts equal-sized) against THIS table, so a
-- misbehaving client fails at complete-time with a 400 rather than deep
-- inside R2 after the whole transfer.
CREATE TABLE IF NOT EXISTS content_upload_parts (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  touched_at INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);
CREATE INDEX IF NOT EXISTS content_upload_parts_upload ON content_upload_parts(upload_id);
