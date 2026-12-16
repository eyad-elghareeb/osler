-- Publish batches, and what each file looked like before the batch ran.
--
-- The dry run says what a publish would change; this is what makes it
-- reversible. Every file in a batch records the published object that was
-- there before it (etag + size, or "nothing" for a file the batch created) and
-- the object the batch put there. An undo restores that prior state and
-- refuses a file that changed since — a second admin publishing over the same
-- file is a conflict a person has to look at, not something an undo should
-- silently overwrite.
--
-- A file that already had bytes is copied to `content-batch-backup/<batch>/…`
-- before it is overwritten, because an etag cannot be turned back into an
-- object. Files the batch created have no backup: undo deletes them.
CREATE TABLE IF NOT EXISTS content_publish_batches (
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  created_at INTEGER NOT NULL,
  files INTEGER NOT NULL DEFAULT 0,
  published INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  undone_at INTEGER
);
CREATE INDEX IF NOT EXISTS content_publish_batches_created ON content_publish_batches(created_at DESC);

CREATE TABLE IF NOT EXISTS content_publish_batch_items (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  staged_key TEXT NOT NULL,
  dst_key TEXT NOT NULL,
  -- NULL prior_etag means the batch created this file.
  prior_etag TEXT,
  prior_size INTEGER,
  backup_key TEXT,
  new_etag TEXT,
  new_size INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS content_publish_batch_items_batch ON content_publish_batch_items(batch_id, status);
