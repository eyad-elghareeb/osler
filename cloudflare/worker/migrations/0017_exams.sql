-- 0017 — Exam mode: proctored exams + server-scored attempts.
--
-- An exam is a scheduled event around an (unpublished) `exam` content pack:
-- students never see the pack through the public content routes — questions
-- and the answer key live in the content object's draft slot, which only the
-- exam endpoints read. All scoring is server-side.
--
-- exams
--   One row per scheduled exam. `content_id` points at a content_objects row
--   with content_type='exam'. `status` gates new attempts:
--     active    — inside the window, attempts allowed
--     closed    — no new attempts (running attempts still submit)
--     converted — the pack was converted to a normal quiz/bank and published;
--                 students keep reading released results
--   `released_at` is orthogonal to status: while NULL, students see only
--   "submitted — awaiting results"; once set, results (and, per
--   `show_answers`, per-question review) are readable by the attempt owner.
--   `release_policy='immediate'` releases on the first submit instead of on
--   an admin action.
--
-- exam_attempts
--   One row per attempt. `answers` is a gzip JSON blob {questionId: choiceIdx}
--   (autosaved progress becomes the graded submission when the deadline
--   passes without an explicit submit — the cron sweep grades it).
--   `question_results` is the per-question grading verdict, also gzip JSON:
--   [{id, chosen, answer, correct}] — computed once at grading time from the
--   draft answer key, never re-derived on read.
--   `question_order` pins the (possibly shuffled) question sequence for the
--   attempt so a resumed attempt and its grading always agree.

CREATE TABLE IF NOT EXISTS exams (
  id               TEXT PRIMARY KEY,
  content_id       TEXT NOT NULL,
  title            TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  attempts_policy  TEXT NOT NULL DEFAULT 'single' CHECK (attempts_policy IN ('single','multiple')),
  max_attempts     INTEGER CHECK (max_attempts IS NULL OR max_attempts > 0),
  available_from   INTEGER,
  available_until  INTEGER,
  release_policy   TEXT NOT NULL DEFAULT 'manual' CHECK (release_policy IN ('immediate','manual')),
  show_answers     TEXT NOT NULL DEFAULT 'full' CHECK (show_answers IN ('full','score_only')),
  passing_percent  INTEGER CHECK (passing_percent IS NULL OR (passing_percent >= 0 AND passing_percent <= 100)),
  shuffle_questions INTEGER NOT NULL DEFAULT 0,
  -- Cached at create/update time so the student list endpoint never reads
  -- pack drafts. The draft is the source of truth; this is a display cache.
  question_count   INTEGER NOT NULL DEFAULT 0,
  language         TEXT NOT NULL DEFAULT 'en',
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','converted')),
  released_at      INTEGER,
  closed_at        INTEGER,
  converted_at     INTEGER,
  created_by       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS exams_status     ON exams(status);
CREATE INDEX IF NOT EXISTS exams_content    ON exams(content_id);

CREATE TABLE IF NOT EXISTS exam_attempts (
  id                        TEXT PRIMARY KEY,
  exam_id                   TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  user_id                   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempt_number            INTEGER NOT NULL,
  status                    TEXT NOT NULL DEFAULT 'in_progress'
                            CHECK (status IN ('in_progress','submitted','expired','abandoned')),
  started_at                INTEGER NOT NULL,
  deadline_at               INTEGER NOT NULL,
  submitted_at              INTEGER,
  time_spent_ms             INTEGER,
  answers                   BLOB,
  answers_compressed        INTEGER NOT NULL DEFAULT 1,
  question_order            TEXT,
  score_percent             REAL,
  correct_count             INTEGER,
  total_questions           INTEGER,
  question_results          BLOB,
  question_results_compressed INTEGER NOT NULL DEFAULT 1,
  auto_submitted            INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS exam_attempts_exam_user ON exam_attempts(exam_id, user_id);
CREATE INDEX IF NOT EXISTS exam_attempts_user      ON exam_attempts(user_id);
CREATE INDEX IF NOT EXISTS exam_attempts_sweep     ON exam_attempts(status, deadline_at);
