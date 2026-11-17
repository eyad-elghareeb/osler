-- Publish-time record of questions edited in an already-published pack.
-- One row per changed pack per publish; students filter it against their own
-- progress so no per-user rows are needed. A "silent" publish writes nothing.
CREATE TABLE IF NOT EXISTS content_edit_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  pack_uid        TEXT NOT NULL,
  pack_title      TEXT NOT NULL,
  category        TEXT NOT NULL,
  content_version TEXT NOT NULL,
  changes_json    TEXT NOT NULL,
  changed_total   INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_content_edit_events_seq ON content_edit_events(id);
CREATE INDEX IF NOT EXISTS idx_content_edit_events_pack ON content_edit_events(pack_uid, id);
