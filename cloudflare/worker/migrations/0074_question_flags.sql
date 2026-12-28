-- 0074_question_flags.sql — auto-flagging statistically suspicious
-- questions (very low correct rate: possible wrong key).
--
-- question_flags is the workflow row, one per (source, cohort,
-- semester, pack, item). Tutor (finished study sessions) and exam
-- evidence are separate rows and never pooled. The snapshot columns
-- are the evidence at last evaluation; the aggregates themselves stay
-- in question_item_stats (telemetry) and exam_question_stats (exams
-- DB) — this table only records that a question crossed the rule and
-- what an admin decided. status false_positive is permanent: the
-- admin verified the question against its source, so it never
-- reappears however the stats move, until manually reopened.
-- answered_at_status is the answered count when the status last
-- changed; a fixed flag reopens only after a fresh minimum sample.
--
-- question_flag_settings is the instance singleton: enabled (the
-- free-tier kill switch — off stops computation and notifications
-- immediately, no redeploy), threshold (correct-rate ceiling,
-- default 0.10) and min_attempts (minimum answered, default 30).
-- No row means the defaults in src/question-flags.ts.
--
-- question_flag_notify_state is the per-scope push rate limiter: one
-- aggregated admin push per cohort/semester per 15-minute window,
-- suppressed counts accumulate in pending_count. The flag row's
-- creation is the dedupe; this table only bounds the buzzing.
--
-- admin_push_preferences gains the question_flagged toggle
-- (default on). The Worker also self-heals all of this
-- (ensureQuestionFlagSchema / ensureAdminPushSchema) for a database
-- that has not applied this migration yet.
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

ALTER TABLE admin_push_preferences
  ADD COLUMN question_flagged INTEGER NOT NULL DEFAULT 1;
