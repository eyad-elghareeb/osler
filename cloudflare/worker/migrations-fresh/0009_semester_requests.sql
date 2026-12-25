-- 0009_semester_requests.sql
--
-- The fresh-chain half of migrations/0061: a student may ask for a
-- semester of their own cohort that is not open to them yet, and staff
-- who hold that cohort approve or reject it (src/semester-requests.ts).
-- Approval opens content only — the `user_semesters` history row —
-- and never moves the student's home pointers.
--
-- The partial unique index keeps at most one PENDING request per
-- (student, semester); decided rows are history, and a rejection does
-- not block asking again.
CREATE TABLE IF NOT EXISTS semester_requests (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE RESTRICT,
  status      TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER,
  decided_by  TEXT REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS semester_requests_one_pending
  ON semester_requests(user_id, semester_id) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS semester_requests_queue
  ON semester_requests(status, cohort_id, created_at);

CREATE INDEX IF NOT EXISTS semester_requests_user
  ON semester_requests(user_id, status, created_at);
