-- 0005_sync.sql — the cohort-native baseline, part 5 of 6.
--
-- The per-user sync documents, one row per (user, cohort, kind).
--
-- WHY THE COHORT IS IN THE KEY
-- The old chain keyed a document by (user_id, kind) — one `qbank` document,
-- one `flashcards` document, for the whole account. That is correct only while
-- a user belongs to exactly one cohort. With membership a student who repeats
-- a year, or takes a semester in another batch, would push their progress in
-- one cohort over the progress in the other, because the merge is
-- last-writer-wins per record and the records collide by key.
--
-- Adding the cohort to the primary key gives each cohort its own document set,
-- and it is what lets a device that switches cohort stop seeing the other
-- cohort's progress. For a user with one cohort — everyone on the current
-- instance — the shape is the same as before, with one extra column.
--
-- A sync request resolves its cohort and semester from the session (see
-- cohort-context.ts); a client may not name one. `users.sync_shard` (kept on
-- the core users table) still says which shard database holds the rows.
--
-- WHY THE SEMESTER IS IN THE KEY TOO
-- A student moving from semester 7 to 8 must keep semester 7's progress, and
-- the pointer on the user moves. If the document were keyed by (user, cohort,
-- kind), the first write after the move would merge 8's records over 7's, key
-- for key. With the semester in the key, each semester's document set is its
-- own and nothing is rewritten.
--
-- `semester_id = ''` means "not semester-scoped" (settings, achievements): the
-- kinds that are about the account rather than the term. It is a sentinel and
-- not NULL because it is part of the primary key, and SQLite allows a NULL in a
-- primary key, which would let two "no semester" rows exist.

PRAGMA foreign_keys = ON;

CREATE TABLE progress_documents (
  user_id     TEXT NOT NULL,
  cohort_id   TEXT NOT NULL,
  semester_id TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL,
  payload     TEXT NOT NULL,
  compressed  INTEGER NOT NULL DEFAULT 0,
  raw_bytes   INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, cohort_id, semester_id, kind)
);

-- Optimistic-concurrency token per document, claimed in the same batch as the
-- rows it describes.
CREATE TABLE sync_document_snapshots (
  user_id     TEXT NOT NULL,
  cohort_id   TEXT NOT NULL,
  semester_id TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, cohort_id, semester_id, kind)
) WITHOUT ROWID;
