-- 0019 — Exam mode v3: sweep + stats indexes for CORE-database deployments.
--
-- Deployments that keep exam tables in the core DB (no EXAMS_DB binding)
-- get the same partial indexes the dedicated exams database ships in
-- migrations-exams/0001:
--   * exam_attempts_sweep — the hourly cron's "grade every expired
--     in_progress attempt" query becomes a tiny range scan over the partial
--     index instead of scanning every attempt row (0017's composite
--     (status, deadline_at) index covered it, but the partial index is an
--     order of magnitude smaller with a large attempts table).
--   * idx_exam_attempts_user_active — enforces one live attempt per student
--     per exam at the storage layer (start/resume race guard).
--   * idx_exam_attempts_user — covers the student list "all my attempts"
--     read and the admin user-detail exam list (user_id, started_at).
--
-- No table changes; idempotent IF NOT EXISTS forms.

CREATE INDEX IF NOT EXISTS exam_attempts_sweep ON exam_attempts(deadline_at) WHERE status = 'in_progress';
CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_attempts_user_active ON exam_attempts(exam_id, user_id) WHERE status = 'in_progress';
DROP INDEX IF EXISTS exam_attempts_user;
CREATE INDEX IF NOT EXISTS idx_exam_attempts_user ON exam_attempts(user_id, started_at);
