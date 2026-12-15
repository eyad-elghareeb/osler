-- What version this instance is on, and how it got here.
--
-- Nothing recorded this before: an instance could not say which release it was
-- running, so nothing could say what an upgrade would be moving it from. The
-- recorded version is written at deploy time; the schema version is read from
-- wrangler's own d1_migrations table rather than kept a second time here.
CREATE TABLE IF NOT EXISTS instance_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Append-only history. A row is written when the recorded version changes, and
-- a failed or rolled-back upgrade leaves its row behind on purpose: the history
-- of what was tried is the point.
CREATE TABLE IF NOT EXISTS instance_upgrades (
  id TEXT PRIMARY KEY,
  from_version TEXT,
  to_version TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  actor TEXT,
  status TEXT NOT NULL,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_instance_upgrades_recorded
  ON instance_upgrades(recorded_at DESC);
