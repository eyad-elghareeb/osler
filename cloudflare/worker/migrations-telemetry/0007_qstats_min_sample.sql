-- Record the privacy min-sample gate used when each answer-stat blob was
-- written. When an operator LOWERS QBANK_STATS_MIN_SAMPLE on redeploy, cached
-- blobs written under a stricter gate never contained the newly eligible
-- cohorts, so the read path must fall back to live aggregation until the cron
-- recomputes them.
ALTER TABLE question_choice_stats_cache ADD COLUMN min_sample INTEGER NOT NULL DEFAULT 0;
