-- 0001 — Exam mode schema (dedicated exams database).
--
-- This database owns the exam tables when the worker binds EXAMS_DB
-- (wrangler.toml). It is the v3 union of core migrations 0017_exams +
-- 0018_exams_v2 + 0019_exams_sweep_index, with one deliberate difference:
-- NO foreign keys to users — the users table lives in the CORE database and
-- D1 cannot reference across databases. Attempt rows store user ids; the
-- admin panels resolve usernames/emails through chunked core-DB lookups
-- (usersById in src/exams.ts).
--
-- Deployments that keep exam tables in the CORE database apply 0017–0019
-- there instead and never run this file.
--
-- The worker also self-heals this schema per isolate (ensureExamSchema in
-- src/exams.ts): a freshly created database whose migrations were not yet
-- applied becomes usable on first request. Migrations remain the source of
-- truth; the bootstrap stays in sync with this file.
--
-- exams            — one scheduled exam event around an exam-type pack
-- exam_attempts    — one row per student attempt (answers + verdict blobs
--                    are gzip+base64; question order is pinned per attempt)
-- exam_question_stats — per-question aggregates maintained INCREMENTALLY at
--                    grading time (one D1 batch per attempt), so the admin
--                    scores panel and CSVs read a small indexed table
--                    instead of inflating every attempt's results blob.
--
-- Free-tier sizing: rows are narrow (config + two compressed blobs capped
-- at ~20k chars of written text per question); a 500-student × 60-question
-- exam with retakes is well under 10 MB. The 500 MB per-database ceiling
-- gives years of headroom, and isolating exams means a runaway exam table
-- can never squeeze auth/content/sync out of the core database.

CREATE TABLE exams (
  id                 TEXT NOT NULL PRIMARY KEY,
  content_id         TEXT NOT NULL,
  title              TEXT NOT NULL,
  duration_minutes   INTEGER NOT NULL CHECK (duration_minutes >= 1 AND duration_minutes <= 600),
  attempts_policy    TEXT NOT NULL DEFAULT 'single' CHECK (attempts_policy IN ('single','multiple')),
  max_attempts       INTEGER,
  available_from     INTEGER,
  available_until    INTEGER,
  release_policy     TEXT NOT NULL DEFAULT 'manual' CHECK (release_policy IN ('immediate','manual')),
  -- SCHEDULED release: the hourly cron flips released_at the moment this
  -- instant passes (manual release still works and wins if it fires first).
  release_at         INTEGER,
  -- Send a "results are out" email to every participant with a verified
  -- address when grades release (manual, scheduled or immediate).
  notify_email       INTEGER NOT NULL DEFAULT 1,
  show_answers       TEXT NOT NULL DEFAULT 'full' CHECK (show_answers IN ('full','score_only')),
  passing_percent    REAL,
  shuffle_questions  INTEGER NOT NULL DEFAULT 0,
  -- Cached at create/update time so the student list endpoint never reads
  -- pack drafts. The draft is the source of truth; this is a display cache.
  question_count     INTEGER NOT NULL DEFAULT 0,
  language           TEXT NOT NULL DEFAULT 'en',
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','converted')),
  released_at        INTEGER,
  closed_at          INTEGER,
  converted_at       INTEGER,
  -- Admin actor id; the users row itself lives in the core database.
  created_by         TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE INDEX exams_status  ON exams(status);
CREATE INDEX exams_content ON exams(content_id);

CREATE TABLE exam_attempts (
  id                        TEXT NOT NULL PRIMARY KEY,
  exam_id                   TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  -- Student id; the users row lives in the core database (no cross-DB FK).
  user_id                   TEXT NOT NULL,
  attempt_number            INTEGER NOT NULL,
  status                    TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','expired','abandoned')),
  started_at                INTEGER NOT NULL,
  deadline_at               INTEGER NOT NULL,
  submitted_at              INTEGER,
  time_spent_ms             INTEGER,
  question_order            TEXT,
  -- {questionId: number | string}: numbers are MCQ / EMQ / passage choice
  -- indexes, strings are written responses (bounded server-side).
  answers                   BLOB,
  answers_compressed        INTEGER,
  question_results          BLOB,
  question_results_compressed INTEGER,
  score_percent             REAL,
  correct_count             REAL,
  total_questions           INTEGER,
  auto_submitted            INTEGER NOT NULL DEFAULT 0,
  -- 'auto'    no written answers, fully graded at submit
  -- 'pending' written answers await manual admin grading
  -- 'graded'  an admin finished grading the written parts
  grading_status            TEXT NOT NULL DEFAULT 'auto' CHECK (grading_status IN ('auto','pending','graded')),
  graded_at                 INTEGER,
  graded_by                 TEXT
);

-- One live attempt per student per exam (start/resume race guard).
CREATE UNIQUE INDEX idx_exam_attempts_user_active ON exam_attempts(exam_id, user_id) WHERE status = 'in_progress';
-- Student list + tracker reads ("all my attempts") + admin user detail.
CREATE INDEX idx_exam_attempts_user ON exam_attempts(user_id, started_at);
-- Scores panel / CSV aggregates.
CREATE INDEX exam_attempts_exam_status ON exam_attempts(exam_id, status);
-- Scheduled-release sweep (hourly cron).
CREATE INDEX exams_scheduled_release ON exams(release_at) WHERE release_at IS NOT NULL AND released_at IS NULL;
-- Grading queue (admin panel + written-grading export).
CREATE INDEX exam_attempts_grading ON exam_attempts(grading_status, submitted_at) WHERE grading_status = 'pending';
-- Deadline sweep: the hourly cron grades expired in_progress attempts;
-- the partial index keeps it a tiny range scan even with thousands of
-- attempts.
CREATE INDEX exam_attempts_sweep ON exam_attempts(deadline_at) WHERE status = 'in_progress';

CREATE TABLE exam_question_stats (
  exam_id      TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  question_id  TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  correct      INTEGER NOT NULL DEFAULT 0,
  wrong        INTEGER NOT NULL DEFAULT 0,
  skipped      INTEGER NOT NULL DEFAULT 0,
  -- score_sum accumulates each attempt's item score on a 0–100 scale, so
  -- `score_sum / attempts` is the item success rate for every item type
  -- (written included).
  score_sum    REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (exam_id, question_id)
);
