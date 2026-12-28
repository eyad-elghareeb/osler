-- 0010_question_flags.sql — fresh half of migrations/0074.
-- Auto-flagging statistically suspicious questions: workflow rows,
-- instance settings (enabled/threshold/min attempts) and the
-- per-scope admin-push rate limiter. See src/question-flags.ts for
-- the rule. admin_push_preferences is not in this chain yet (the
-- worker self-heals it), so its question_flagged column arrives with
-- that table's own fresh migration, not here.

CREATE TABLE IF NOT EXISTS question_flag_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1,
  threshold REAL NOT NULL DEFAULT 0.1,
  min_attempts INTEGER NOT NULL DEFAULT 30,
  updated_by TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS question_flags (
  source TEXT NOT NULL CHECK (source IN ('tutor', 'exam')),
  cohort_id TEXT NOT NULL DEFAULT '',
  semester_id TEXT NOT NULL DEFAULT '',
  pack_uid TEXT NOT NULL,
  item_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'false_positive', 'confirmed', 'fixed')),
  note TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  answered INTEGER NOT NULL DEFAULT 0,
  correct REAL NOT NULL DEFAULT 0,
  correct_rate REAL,
  wilson_low REAL,
  wilson_high REAL,
  discrimination REAL,
  upper_answered INTEGER,
  upper_correct_rate REAL,
  reasons_json TEXT NOT NULL DEFAULT '[]',
  options_json TEXT NOT NULL DEFAULT '[]',
  severity TEXT,
  still_suspicious INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  status_changed_at INTEGER NOT NULL,
  status_changed_by TEXT,
  answered_at_status INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source, cohort_id, semester_id, pack_uid, item_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_question_flags_status_scope
  ON question_flags(status, cohort_id, semester_id);

CREATE TABLE IF NOT EXISTS question_flag_notify_state (
  cohort_id TEXT NOT NULL DEFAULT '',
  semester_id TEXT NOT NULL DEFAULT '',
  last_notified_at INTEGER NOT NULL DEFAULT 0,
  pending_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cohort_id, semester_id)
) WITHOUT ROWID;
