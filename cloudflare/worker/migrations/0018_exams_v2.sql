-- 0018 — Exam mode v2: mixed question types, manual grading, schedules,
-- release emails, and precomputed per-question analytics.
--
-- New exams columns:
--   release_at    — SCHEDULED release: the hourly cron flips released_at the
--                   moment this instant passes (manual release still works and
--                   wins if it happens first). Orthogonal to release_policy:
--                   'immediate' exams ignore it.
--   notify_email  — send a "results are out" email to every participant with a
--                   verified address when grades release (manual, scheduled or
--                   immediate). Best-effort; failures are logged to email_log.
--
-- New exam_attempts columns:
--   grading_status — 'auto'    no written answers, fully graded at submit
--                    'pending' written answers await manual admin grading
--                    'graded'  an admin finished grading the written parts
--   graded_at / graded_by      — when/who finished the manual pass
--   answers        — now holds {questionId: number | string}: numbers are MCQ
--                    / EMQ / passage choice indexes, strings are written
--                    responses (bounded server-side).
--
-- exam_question_stats — per-question aggregates maintained INCREMENTALLY at
--   grading time (one D1 batch per attempt), so the admin scores panel reads
--   a small indexed table instead of inflating + gunzipping every attempt's
--   question_results blob. score_sum accumulates each attempt's item score
--   on a 0–100 scale (100 / 0 for auto-graded items, 0–100 for written), so
--   `score_sum / attempts` is the item success rate for every item type.

ALTER TABLE exams ADD COLUMN release_at INTEGER;
ALTER TABLE exams ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1;

ALTER TABLE exam_attempts ADD COLUMN grading_status TEXT NOT NULL DEFAULT 'auto'
  CHECK (grading_status IN ('auto','pending','graded'));
ALTER TABLE exam_attempts ADD COLUMN graded_at INTEGER;
ALTER TABLE exam_attempts ADD COLUMN graded_by TEXT;

CREATE TABLE IF NOT EXISTS exam_question_stats (
  exam_id      TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  question_id  TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  correct      INTEGER NOT NULL DEFAULT 0,
  wrong        INTEGER NOT NULL DEFAULT 0,
  skipped      INTEGER NOT NULL DEFAULT 0,
  score_sum    REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (exam_id, question_id)
);

CREATE INDEX IF NOT EXISTS exams_scheduled_release ON exams(release_at)
  WHERE release_at IS NOT NULL AND released_at IS NULL;
CREATE INDEX IF NOT EXISTS exam_attempts_grading ON exam_attempts(grading_status, submitted_at)
  WHERE grading_status = 'pending';
CREATE INDEX IF NOT EXISTS exam_attempts_exam_status ON exam_attempts(exam_id, status);
