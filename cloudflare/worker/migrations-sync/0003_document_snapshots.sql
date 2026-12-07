-- A logical document version is the snapshot token for optimistic sync push.
-- The worker creates a row lazily from the first client's observed version,
-- then claims the next version in the same atomic batch as its document rows.
CREATE TABLE IF NOT EXISTS sync_document_snapshots (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
) WITHOUT ROWID;
