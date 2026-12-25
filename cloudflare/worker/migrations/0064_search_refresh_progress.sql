-- 0064_search_refresh_progress.sql
--
-- Per-pack resume progress for the search refresh, keyed by the same
-- slice as search_state: (cohort_id, semester_id, category).
--
-- Why: a category too big for one pass (the per-pass D1 write cap, or the
-- free-plan op wall at ~31 pack reads) stays dirty for several hourly
-- rounds. The writes were already delta-only, but every round re-read
-- every pack body from R2 and re-ran the per-pack document diff — a
-- SELECT of each already-indexed document plus its FTS row — for packs
-- that were fully synced, just to discover they were unchanged. Measured
-- locally (miniflare D1 meta) on a 20-pack x 100-document slice under an
-- 800-row write cap: 11 passes, 24,231 rows read and 130 pack-body reads
-- to index 20 packs; a 60-pack slice under the op wall never completed
-- within one hour's rotation at all.
--
-- One row per pack a partial sweep fully synced, storing its document
-- count, its capped flag, and its question refs (the qid index is built
-- from every pack's refs on the completing pass, and a skipped pack's
-- body is not read again). content_version carries the manifest version
-- plus a fingerprint of the pack list: every publish bumps the version,
-- so a content change invalidates the sweep's progress and the next pass
-- diffs in full. Rows are deleted when the sweep completes or the
-- manifest disappears. A Worker deployed before this migration lands
-- simply has no table and keeps the old full-diff rounds.
CREATE TABLE IF NOT EXISTS search_refresh_progress (
  cohort_id TEXT NOT NULL DEFAULT 'default',
  semester_id TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  content_version TEXT NOT NULL,
  documents INTEGER NOT NULL DEFAULT 0,
  capped INTEGER NOT NULL DEFAULT 0,
  refs TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (cohort_id, semester_id, category, pack_key)
);
