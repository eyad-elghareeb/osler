-- 0003_learning_and_stats.sql — the cohort-native baseline, part 3 of 6.
--
-- The learning layer: cards and FSRS scheduling (item 1), the review loop that
-- feeds cards from wrong answers (item 2), peer percentiles that are actually
-- peer percentiles (item 3), question analysis per cohort (item 4), exams, and
-- .apkg export state (item 6).
--
-- One table in here is the substrate for three of the nine items:
-- `attempt_items` — one row per answered item, per user, per session. It is
-- what lets "a wrong answer enters review" work without the device, what a
-- real percentile is computed from, and what question analysis counts. The old
-- chain had none of it: qbank results lived only in a per-device sync
-- document, and the question counters it did keep were keyed by pack and item
-- with no user and no cohort.

PRAGMA foreign_keys = ON;

-- ── Cards and FSRS ───────────────────────────────────────────────────────
--
-- A card row is a SCHEDULING row: one per user, per reviewable unit. The
-- authored deck stays content (an R2 pack under content-files/flashcard/…),
-- and a qbank question a student turns into a card stays content too — what
-- lives here is the state that makes it come back at the right time.
--
-- `source` + `source_ref` is the identity: `deck:<deckUid>:<cardId>#<unit>`
-- for an authored flashcard (a cloze card is one unit per blank, which is what
-- the client already treats as a review), `qbank:<packUid>:<itemId>` for a
-- card made from a question, `exam:<examId>:<itemId>` for one made from a
-- wrong exam answer. UNIQUE (user_id, cohort_id, source, source_ref) is what
-- makes "make a card from this question" idempotent — tapping it twice returns
-- the existing card instead of resetting its schedule.
--
-- `front` / `back` are a SNAPSHOT of the text at the moment the card was
-- made, and `content_version` says which version that was. A card must survive
-- its source pack being edited, unpublished or deleted (a student's review
-- history cannot depend on an admin's later edit), and the version lets a
-- "this question changed" refresh be offered instead of silently swapping the
-- text under a schedule.
--
-- FSRS columns are the algorithm's own state (FSRS-5/6: stability, difficulty,
-- due, elapsed/scheduled days, learning steps, reps, lapses). Storing the
-- algorithm's state rather than deriving it keeps a future FSRS version from
-- silently reinterpreting history: the parameters a review was graded under
-- are recorded on the review row.
CREATE TABLE cards (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id       TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  -- The semester the card was made in, and it never changes: a student moving
  -- from 7 to 8 keeps every card from 7, still tagged 7, still reviewable.
  semester_id     TEXT NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('deck', 'qbank', 'exam', 'manual', 'import')),
  source_ref      TEXT NOT NULL,
  deck_uid        TEXT,
  pack_uid        TEXT,
  item_id         TEXT,
  unit            INTEGER NOT NULL DEFAULT 0,
  front           TEXT NOT NULL,
  back            TEXT NOT NULL,
  content_version TEXT,
  state           TEXT NOT NULL DEFAULT 'new'
                  CHECK (state IN ('new', 'learning', 'review', 'relearning')),
  due_at          INTEGER,
  stability       REAL,
  difficulty      REAL,
  elapsed_days    INTEGER NOT NULL DEFAULT 0,
  scheduled_days  INTEGER NOT NULL DEFAULT 0,
  learning_step   INTEGER NOT NULL DEFAULT 0,
  reps            INTEGER NOT NULL DEFAULT 0,
  lapses          INTEGER NOT NULL DEFAULT 0,
  last_review_at  INTEGER,
  suspended       INTEGER NOT NULL DEFAULT 0 CHECK (suspended IN (0, 1)),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (user_id, cohort_id, semester_id, source, source_ref),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
-- The review queue spans semesters on purpose: a student in 8 revising for
-- finals still needs 7's cards. The semester filter is a narrowing, never a
-- widening.
CREATE INDEX cards_due ON cards(user_id, due_at) WHERE suspended = 0;
CREATE INDEX cards_semester_due ON cards(user_id, cohort_id, semester_id, due_at) WHERE suspended = 0;
CREATE INDEX cards_cohort_source ON cards(cohort_id, pack_uid, item_id);

-- The review log. Append-only: a card's current state is in `cards`, and this
-- is the history that makes it explainable ("why is this due in 40 days?"),
-- that a device can replay after being offline, and that FSRS parameter
-- optimisation reads later. `params_id` names the parameter set the grade was
-- taken under.
CREATE TABLE card_reviews (
  id             TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id      TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id    TEXT NOT NULL,
  rating         INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 4),
  state_before   TEXT NOT NULL,
  state_after    TEXT NOT NULL,
  due_at         INTEGER NOT NULL,
  stability      REAL,
  difficulty     REAL,
  elapsed_days   INTEGER NOT NULL DEFAULT 0,
  scheduled_days INTEGER NOT NULL DEFAULT 0,
  duration_ms    INTEGER,
  params_id      TEXT,
  reviewed_at    INTEGER NOT NULL,
  -- A device that was offline for a week sends the reviews it queued; the id
  -- is the client's, so a re-sent batch cannot double-count.
  client_review_id TEXT,
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX card_reviews_client_id
  ON card_reviews(user_id, client_review_id) WHERE client_review_id IS NOT NULL;
CREATE INDEX card_reviews_card ON card_reviews(card_id, reviewed_at DESC);

-- FSRS weights. A row with user_id NULL and cohort_id NULL is the instance
-- default; a cohort row overrides it for everyone in that cohort; a user row
-- overrides both. Resolved narrowest-first at review time. (Per-user
-- optimisation is optional; the table exists so turning it on is a row, not a
-- migration.)
CREATE TABLE fsrs_params (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT REFERENCES users(id) ON DELETE CASCADE,
  cohort_id          TEXT REFERENCES cohorts(id) ON DELETE CASCADE,
  weights            TEXT NOT NULL,
  desired_retention  REAL NOT NULL DEFAULT 0.9,
  created_at         INTEGER NOT NULL,
  CHECK (user_id IS NOT NULL OR cohort_id IS NOT NULL OR (user_id IS NULL AND cohort_id IS NULL))
);
CREATE UNIQUE INDEX fsrs_params_scope
  ON fsrs_params(COALESCE(user_id, ''), COALESCE(cohort_id, ''));

-- ── The loop: every answered item ────────────────────────────────────────
--
-- One row per answered item, per user, per session. Written by the same ingest
-- that already receives finished study sessions (index.ts → question-quality),
-- so no new client surface is needed to fill it.
--
-- What it is for:
--   * item 2, close the loop: the wrong answers in here are what a card is
--     made from, automatically or on a tap;
--   * item 3, percentile: a student's score on a pack, against their cohort's;
--   * item 4, question analysis: attempts, correctness, distractor choice and
--     timing per cohort, with a user column so a suspicious pattern can be
--     told apart from a broken question.
--
-- Volume: rows are per answered item, so a cohort of 200 students doing 40
-- items a day is 8,000 rows/day. That is a real share of D1's account-wide
-- 100,000 rows/day, so this table is telemetry-shard material and carries a
-- retention window (180 days by default, pruned by the hourly sweep) while the
-- aggregates it feeds are permanent. The UNIQUE key is the idempotency guard:
-- a client re-pushing a session it never saw acknowledged writes nothing.
CREATE TABLE attempt_items (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id      TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id    TEXT NOT NULL,
  source         TEXT NOT NULL CHECK (source IN ('session', 'exam')),
  session_id     TEXT NOT NULL,
  exam_id        TEXT,
  pack_uid       TEXT NOT NULL,
  item_id        TEXT NOT NULL,
  item_index     INTEGER,
  correct        INTEGER NOT NULL DEFAULT 0 CHECK (correct IN (0, 1)),
  skipped        INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0, 1)),
  chosen         TEXT,
  ms             INTEGER,
  flagged        INTEGER NOT NULL DEFAULT 0 CHECK (flagged IN (0, 1)),
  revealed       INTEGER NOT NULL DEFAULT 0 CHECK (revealed IN (0, 1)),
  created_at     INTEGER NOT NULL,
  UNIQUE (user_id, source, session_id, item_id),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE INDEX attempt_items_scope_item ON attempt_items(cohort_id, semester_id, pack_uid, item_id);

-- ── Percentiles that are percentiles ─────────────────────────────────────
--
-- The old client computed a "percentile" from the student's own score:
-- `Math.round(pct * 0.9 + 5)` (results-view.tsx:308, tracker-tab.tsx:889,
-- session-history.tsx:447) — a monotone restatement of the score that reads as
-- "you beat 92% of students" while no other student is involved. Fixing it
-- needs a peer distribution the server can answer in one read, which is what
-- these two tables are.
--
-- `pack_scores` is one row per user per pack: best and last percentage, and
-- how many finished sessions. `score_buckets` is the distribution the
-- percentile is read from: ten fixed buckets per (cohort, source, item), so
-- "how many scored below me" is a sum of at most nine counters instead of a
-- scan of every student. Buckets are 10 points wide (0–9, 10–19, …) and the
-- percentile is reported with the sample size it came from, because a
-- percentile over 6 students is noise.
CREATE TABLE pack_scores (
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id      TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id    TEXT NOT NULL,
  pack_uid       TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  best_percent   REAL,
  last_percent   REAL,
  last_at        INTEGER,
  PRIMARY KEY (user_id, cohort_id, semester_id, pack_uid),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE INDEX pack_scores_scope_pack ON pack_scores(cohort_id, semester_id, pack_uid);

-- One row per counted attempt session (migration 0057 on the old chain):
-- the marker lands in the same atomic batch as the session's items, and
-- only the pass that lands it moves pack_scores/score_buckets, so a
-- partial replay cannot count one session twice. Pruned past the
-- attempt_items retention window by the cron, bounded per run.
CREATE TABLE attempt_session_markers (
  user_id     TEXT NOT NULL,
  cohort_id   TEXT NOT NULL,
  semester_id TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('session', 'exam')),
  session_id  TEXT NOT NULL,
  pack_uid    TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, cohort_id, semester_id, source, session_id, pack_uid)
) WITHOUT ROWID;

CREATE TABLE score_buckets (
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('pack', 'exam')),
  item_key    TEXT NOT NULL,
  bucket      INTEGER NOT NULL CHECK (bucket BETWEEN 0 AND 9),
  n           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cohort_id, semester_id, source, item_key, bucket),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
) WITHOUT ROWID;

-- ── Question analysis, per cohort ────────────────────────────────────────
--
-- The old chain pooled question stats across the whole instance
-- (question_choice_stats, question_item_stats) with a qid as the only key — so
-- a question used by two batches reported one number, and the cohort that
-- never saw it counted toward its discrimination. Every row here carries the
-- cohort, which is what makes item 4 correct on a multi-tenant instance
-- instead of needing to be rebuilt afterwards.
--
-- `options_json` is option index → score decile → attempts (the bounded
-- matrix the old chain used); `time_json` is one counter per timing bucket.
-- Keeping the shape means the existing analysis code keeps working with one
-- more bind parameter.
CREATE TABLE question_item_stats (
  cohort_id      TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id    TEXT NOT NULL,
  pack_uid       TEXT NOT NULL,
  item_id        TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  correct        INTEGER NOT NULL DEFAULT 0,
  wrong          INTEGER NOT NULL DEFAULT 0,
  skipped        INTEGER NOT NULL DEFAULT 0,
  ms_sum         INTEGER NOT NULL DEFAULT 0,
  ms_count       INTEGER NOT NULL DEFAULT 0,
  flag_count     INTEGER NOT NULL DEFAULT 0,
  revealed_count INTEGER NOT NULL DEFAULT 0,
  options_json   TEXT NOT NULL DEFAULT '[]',
  time_json      TEXT NOT NULL DEFAULT '[]',
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (cohort_id, semester_id, pack_uid, item_id),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
) WITHOUT ROWID;

-- How many students picked each option, per cohort. The distractor view reads
-- this; `question_item_stats` holds the deciles the discrimination maths needs.
CREATE TABLE question_option_stats (
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id TEXT NOT NULL,
  pack_uid    TEXT NOT NULL,
  item_id     TEXT NOT NULL,
  choice      INTEGER NOT NULL,
  options_count INTEGER NOT NULL DEFAULT 0,
  n           INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (cohort_id, semester_id, pack_uid, item_id, choice),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
) WITHOUT ROWID;

-- The idempotency ledger for the ingest: one row per (user, session) already
-- counted, so a re-pushed session cannot inflate any counter above.
CREATE TABLE question_item_sources (
  user_id     TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id TEXT NOT NULL,
  pack_uid   TEXT NOT NULL DEFAULT '',
  items       INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, session_id),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
) WITHOUT ROWID;
CREATE INDEX question_item_sources_created ON question_item_sources(created_at);

-- Generic cursor for bounded background jobs (index rebuild, backfills).
CREATE TABLE analytics_job_state (
  name       TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

-- ── Exams ────────────────────────────────────────────────────────────────
--
-- An exam belongs to one cohort (or to `shared`, for a college-wide mock). The
-- attempt carries the cohort it was STARTED in, snapshotted, so moving a
-- student between batches later does not move their marks with them — the old
-- chain reached the same answer in code (exams.ts:1647, "cohort changes
-- preserve attempt ownership"); here the row records it.
CREATE TABLE exam_folders (
  id         TEXT PRIMARY KEY,
  cohort_id  TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  parent_id  TEXT REFERENCES exam_folders(id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  position   INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX exam_folders_cohort ON exam_folders(cohort_id, parent_id, position);

CREATE TABLE exams (
  id                TEXT PRIMARY KEY,
  cohort_id         TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id       TEXT,
  folder_id         TEXT REFERENCES exam_folders(id) ON DELETE SET NULL,
  content_id        TEXT NOT NULL,
  title             TEXT NOT NULL,
  duration_minutes  INTEGER NOT NULL CHECK (duration_minutes BETWEEN 1 AND 600),
  attempts_policy   TEXT NOT NULL DEFAULT 'single'
                    CHECK (attempts_policy IN ('single', 'multiple')),
  max_attempts      INTEGER,
  available_from    INTEGER,
  available_until   INTEGER,
  release_policy    TEXT NOT NULL DEFAULT 'manual'
                    CHECK (release_policy IN ('immediate', 'manual')),
  release_at        INTEGER,
  notify_email      INTEGER NOT NULL DEFAULT 1 CHECK (notify_email IN (0, 1)),
  show_answers      TEXT NOT NULL DEFAULT 'full'
                    CHECK (show_answers IN ('full', 'score_only')),
  passing_percent   REAL,
  shuffle_questions INTEGER NOT NULL DEFAULT 0 CHECK (shuffle_questions IN (0, 1)),
  question_count    INTEGER NOT NULL DEFAULT 0,
  language          TEXT NOT NULL DEFAULT 'en',
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'closed', 'converted')),
  released_at       INTEGER,
  closed_at         INTEGER,
  converted_at      INTEGER,
  created_by        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE INDEX exams_cohort_status ON exams(cohort_id, semester_id, status);
CREATE INDEX exams_content ON exams(content_id);
CREATE INDEX exams_scheduled_release ON exams(release_at)
  WHERE release_at IS NOT NULL AND released_at IS NULL;

CREATE TABLE exam_attempts (
  id                        TEXT PRIMARY KEY,
  exam_id                   TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  user_id                   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id                 TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id               TEXT NOT NULL,
  attempt_number            INTEGER NOT NULL,
  status                    TEXT NOT NULL DEFAULT 'in_progress'
                            CHECK (status IN ('in_progress', 'submitted', 'expired', 'abandoned')),
  started_at                INTEGER NOT NULL,
  deadline_at               INTEGER NOT NULL,
  submitted_at              INTEGER,
  time_spent_ms             INTEGER,
  question_order            TEXT,
  answers                   BLOB,
  answers_compressed        INTEGER,
  question_results          BLOB,
  question_results_compressed INTEGER,
  answer_key                TEXT,
  score_percent             REAL,
  correct_count             REAL,
  total_questions           INTEGER,
  auto_submitted            INTEGER NOT NULL DEFAULT 0 CHECK (auto_submitted IN (0, 1)),
  grading_status            TEXT NOT NULL DEFAULT 'auto'
                            CHECK (grading_status IN ('auto', 'pending', 'graded')),
  graded_at                 INTEGER,
  graded_by                 TEXT REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (exam_id, user_id, attempt_number),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE INDEX exam_attempts_user ON exam_attempts(user_id, started_at DESC);
CREATE INDEX exam_attempts_exam_status ON exam_attempts(exam_id, status);
CREATE INDEX exam_attempts_cohort ON exam_attempts(cohort_id, submitted_at DESC);
CREATE INDEX exam_attempts_grading ON exam_attempts(grading_status, submitted_at)
  WHERE grading_status = 'pending';
CREATE INDEX exam_attempts_sweep ON exam_attempts(deadline_at) WHERE status = 'in_progress';

CREATE TABLE exam_question_stats (
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  exam_id     TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  correct     INTEGER NOT NULL DEFAULT 0,
  wrong       INTEGER NOT NULL DEFAULT 0,
  skipped     INTEGER NOT NULL DEFAULT 0,
  score_sum   REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (cohort_id, exam_id, question_id)
) WITHOUT ROWID;

-- ── .apkg export ─────────────────────────────────────────────────────────
--
-- An export is a job, not a synchronous download: building a deck with media
-- is seconds to minutes and a Worker request is not the place for it. The row
-- is the job's whole state, `r2_key` is where the finished file sits (under
-- tenants/<cohort>/exports/<user>/…), and `expires_at` is what the sweep
-- deletes. `card_count` and `bytes` are what the UI shows before the download
-- starts.
CREATE TABLE apkg_exports (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id TEXT,
  scope       TEXT NOT NULL CHECK (scope IN ('all', 'pack', 'deck', 'due')),
  scope_ref   TEXT,
  status      TEXT NOT NULL DEFAULT 'queued'
              CHECK (status IN ('queued', 'building', 'ready', 'failed', 'expired')),
  r2_key      TEXT,
  bytes       INTEGER,
  card_count  INTEGER,
  media_count INTEGER,
  error       TEXT,
  created_at  INTEGER NOT NULL,
  ready_at    INTEGER,
  expires_at  INTEGER,
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE INDEX apkg_exports_user ON apkg_exports(user_id, created_at DESC);
CREATE INDEX apkg_exports_pending ON apkg_exports(status) WHERE status IN ('queued', 'building');
