-- 0057_attempt_session_markers.sql
--
-- One row per counted attempt session, keyed exactly like the pack score
-- it protects. `applyAttemptBatch` inserts the marker in the same atomic
-- batch as the session's items and only moves `pack_scores` /
-- `score_buckets` when the marker actually landed, so a partial replay
-- (some items already stored, the rest new) no longer increments the
-- attempt count and the peer histogram once per retry (#552 fixed the
-- per-question counters; this is the remainder it named).
--
-- No backfill: sessions stored before this migration have no marker, so
-- their first partial replay after it counts once more (the old
-- behaviour, not worse) and the marker that replay lands stops every
-- later one. Backfilling would bill one D1 write per historical session
-- at deploy time, almost all for sessions that will never be replayed.
--
-- WITHOUT ROWID with the full key as primary key: the marker is only
-- ever probed by its key, so it bills one row per session and no index
-- maintenance on top. The cron prunes markers past the attempt_items
-- retention window (180 days), bounded per run like every other prune.
CREATE TABLE IF NOT EXISTS attempt_session_markers (
  user_id     TEXT NOT NULL,
  cohort_id   TEXT NOT NULL,
  semester_id TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('session', 'exam')),
  session_id  TEXT NOT NULL,
  pack_uid    TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, cohort_id, semester_id, source, session_id, pack_uid)
) WITHOUT ROWID;
