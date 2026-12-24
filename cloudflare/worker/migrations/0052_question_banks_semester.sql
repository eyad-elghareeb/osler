-- A D1 question bank can belong to one semester (0052).
--
-- Content, announcements and search already narrow by semester inside a
-- batch (`tenants/<batch>/s/<semester>/…`, `announcements.semester_id`,
-- `search_docs.semester_id`); the bank registry stopped at the batch, so a
-- semester-10 bank was listed, readable and answerable by every semester-9
-- student in the same batch. The fresh-instance chain already modelled
-- this column (migrations-fresh/0002, with the composite foreign key and
-- the per-semester slug index); this brings the incremental chain to the
-- same shape.
--
-- NULL (every existing bank) stays batch-wide exactly as before: an admin
-- narrows a bank to a semester explicitly, and clearing it reopens the
-- bank to the whole batch. Slug uniqueness moves with the scope, so
-- semester 9 and semester 10 can each hold an `ent` bank the way two
-- batches already could.
ALTER TABLE question_banks ADD COLUMN semester_id TEXT;

DROP INDEX IF EXISTS question_banks_cohort_slug;
CREATE UNIQUE INDEX IF NOT EXISTS question_banks_cohort_slug
  ON question_banks(cohort_id, COALESCE(semester_id, ''), slug);
CREATE INDEX IF NOT EXISTS question_banks_cohort_semester_status
  ON question_banks(cohort_id, semester_id, status, created_at DESC);
