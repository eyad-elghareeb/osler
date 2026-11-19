-- 0019_question_stats_cache.sql - precomputed student-facing answer stats.
--
-- Students used to read question_choice_stats live and group/divide the raw
-- counters on every GET /v1/qbank/stats. The 12h cron now writes one JSON
-- blob per pack here (with the privacy min-sample gate already applied), and
-- the student read is a single primary-key lookup. Admin still reads the raw
-- table at minSample=0, so its detailed view is unchanged.

CREATE TABLE IF NOT EXISTS question_choice_stats_cache (
  uid                TEXT NOT NULL PRIMARY KEY,
  stats              TEXT NOT NULL,
  percentages        TEXT NOT NULL,
  computed_at        INTEGER NOT NULL,
  source_max_updated INTEGER NOT NULL
) WITHOUT ROWID;
