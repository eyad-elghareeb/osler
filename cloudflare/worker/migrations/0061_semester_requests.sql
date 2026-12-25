-- 0061_semester_requests.sql
--
-- A student may ask for a semester of their own cohort that is not open
-- to them yet, and staff who hold that cohort approve or reject the
-- ask from the Access panel (src/semester-requests.ts). Approval opens
-- content only: it writes the `user_semesters` history row the seam
-- reads as reachable, and never moves the student's home cohort or
-- home semester pointers.
--
-- One row per ask. The partial unique index is the idempotence rule:
-- at most one PENDING request per (student, semester), however often
-- the button is pressed. Decided rows are kept as history — a
-- rejection does not block asking again (a new row), and an approval
-- is the record of who opened the semester and when.
--
-- The worker also self-heals this table (ensureSemesterRequestsSchema)
-- on a database that has not applied this migration yet, with the same
-- DDL; IF NOT EXISTS keeps the two from fighting.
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

-- The admin queue: pending first, scoped by cohort, oldest first.
CREATE INDEX IF NOT EXISTS semester_requests_queue
  ON semester_requests(status, cohort_id, created_at);

-- The student's own asks: pending cap and latest-answer lookup.
CREATE INDEX IF NOT EXISTS semester_requests_user
  ON semester_requests(user_id, status, created_at);
