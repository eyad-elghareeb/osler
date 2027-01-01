-- 0002_content_and_search.sql — the cohort-native baseline, part 2 of 6.
--
-- Content, publishing, question banks, search and entitlements. Everything
-- here is cohort-owned except the reserved `shared` cohort, which is how
-- instance-wide content (the college library, a shared bank) is spelled.
--
-- WHAT CHANGES FROM THE OLD CHAIN
--   * content_objects, content_uploads, publish batches, edit events, question
--     banks and search all carry a real cohort_id with a foreign key. The old
--     chain added the column late (0033, 0034, 0038, 0040) and defaulted it to
--     `default`, which is why a second cohort's publish collided on the
--     published-key unique index until 0033 removed it.
--   * Storage keys are uniform: every object lives under
--     `tenants/<cohort>/content-files/…`, including the shared cohort
--     (`tenants/shared/…`). The old chain gave the default cohort NO prefix so
--     existing keys stayed put; a fresh instance has no such history, so the
--     special case (and the code that carried it) is gone.
--   * `published_body_sha1` is part of the baseline, not a later ALTER: the
--     content import in docs/cohort-native-schema.md verifies every object
--     against it.

PRAGMA foreign_keys = ON;

-- ── The content registry ─────────────────────────────────────────────────
--
-- One row per managed object (a pack's questions.json, a PDF, a video, an
-- image). `published_r2_key` is the LOGICAL path a student requests
-- (`content-files/qbank/cardiology/questions.json`); the storage prefix is
-- applied by the bucket wrapper, so the logical key never contains the cohort
-- and the registry is what says whose it is.
--
-- The unique index is per cohort, so two batches can both publish
-- `content-files/qbank/final/questions.json` — the collision 0033 exists to
-- remove — while one cohort still cannot have two objects on one path.
CREATE TABLE content_objects (
  id                     TEXT PRIMARY KEY,
  cohort_id              TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  -- The semester this content belongs to, or NULL for the whole batch. The
  -- composite foreign key below is what makes a semester from another batch a
  -- write error rather than a row nobody can read.
  semester_id            TEXT,
  r2_key_base            TEXT NOT NULL UNIQUE,
  content_type           TEXT NOT NULL,
  title                  TEXT,
  language               TEXT NOT NULL DEFAULT 'en',
  status                 TEXT NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft', 'pending', 'published', 'rejected')),
  created_by             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  submitted_at           INTEGER,
  reviewed_by            TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at            INTEGER,
  rejection_reason       TEXT,
  scheduled_publish_at   INTEGER,
  scheduled_unpublish_at INTEGER,
  published_r2_key       TEXT,
  -- SHA-1 of the bytes that were published. The import path verifies the
  -- source instance's object against this before it writes the target's.
  published_body_sha1    TEXT,
  origin_r2_key          TEXT,
  target_path            TEXT,
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
-- Published keys are unique per SCOPE, and the scope is (batch, semester).
-- Two semesters of one batch legitimately publish the same logical path
-- (content-files/qbank/final/questions.json) just as two batches do.
CREATE UNIQUE INDEX content_objects_cohort_published_key
  ON content_objects(cohort_id, COALESCE(semester_id, ''), published_r2_key)
  WHERE published_r2_key IS NOT NULL;
CREATE INDEX content_objects_semester ON content_objects(cohort_id, semester_id, status);
CREATE INDEX content_objects_cohort_status
  ON content_objects(cohort_id, status, updated_at DESC);
CREATE INDEX content_objects_creator_status
  ON content_objects(created_by, status, updated_at DESC);
CREATE INDEX content_objects_scheduled_publish
  ON content_objects(scheduled_publish_at) WHERE scheduled_publish_at IS NOT NULL;
CREATE INDEX content_objects_scheduled_unpublish
  ON content_objects(scheduled_unpublish_at) WHERE scheduled_unpublish_at IS NOT NULL;
CREATE INDEX content_objects_origin_key ON content_objects(origin_r2_key);

-- Multipart upload bookkeeping. Cohort-owned because the sweep must be able to
-- answer "whose upload is this" when it aborts one, and semester-stamped so
-- it can rebind to the exact prefix the parts were staged under (migration
-- 0080 on the upgrade path).
CREATE TABLE content_uploads (
  upload_id      TEXT PRIMARY KEY,
  cohort_id      TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id    TEXT,
  r2_key         TEXT NOT NULL,
  admin_user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  declared_size  INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  touched_at     INTEGER NOT NULL
);
CREATE INDEX content_uploads_sweep ON content_uploads(touched_at);
CREATE INDEX content_uploads_admin ON content_uploads(admin_user_id);

CREATE TABLE content_upload_parts (
  upload_id   TEXT NOT NULL REFERENCES content_uploads(upload_id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL,
  size_bytes  INTEGER NOT NULL,
  touched_at  INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);

-- A publish batch is per cohort: undoing one must never reach into another
-- cohort's keys, and `backup_key` is a per-cohort R2 path.
CREATE TABLE content_publish_batches (
  id          TEXT PRIMARY KEY,
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id TEXT,
  actor_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  files       INTEGER NOT NULL DEFAULT 0,
  published   INTEGER NOT NULL DEFAULT 0,
  failed      INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'open'
              CHECK (status IN ('open', 'done', 'undone', 'failed')),
  undone_at   INTEGER,
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE INDEX content_publish_batches_created ON content_publish_batches(created_at DESC);
CREATE INDEX content_publish_batches_cohort ON content_publish_batches(cohort_id, created_at DESC);

CREATE TABLE content_publish_batch_items (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL REFERENCES content_publish_batches(id) ON DELETE CASCADE,
  staged_key  TEXT NOT NULL,
  dst_key     TEXT NOT NULL,
  -- NULL prior_etag means the batch created this file.
  prior_etag  TEXT,
  prior_size  INTEGER,
  backup_key  TEXT,
  new_etag    TEXT,
  new_size    INTEGER,
  status      TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'published', 'failed', 'skipped')),
  created_at  INTEGER NOT NULL
);
CREATE INDEX content_publish_batch_items_batch ON content_publish_batch_items(batch_id, status);

-- The "what changed in this pack" feed students poll. Cohort-owned: a 2027
-- student must never see that 2026's pack changed.
CREATE TABLE content_edit_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  cohort_id       TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id     TEXT,
  pack_uid        TEXT NOT NULL,
  pack_title      TEXT NOT NULL,
  category        TEXT NOT NULL,
  content_version TEXT NOT NULL,
  changes_json    TEXT NOT NULL,
  changed_total   INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE INDEX content_edit_events_cohort ON content_edit_events(cohort_id, id);

-- ── Question banks ───────────────────────────────────────────────────────
--
-- A bank is a cohort's private store of authored questions. `slug` is unique
-- per cohort (the old chain made it globally unique, which stopped two batches
-- having a bank called `final`).
CREATE TABLE question_banks (
  id           TEXT PRIMARY KEY,
  cohort_id    TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id  TEXT,
  slug         TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 64),
  name         TEXT NOT NULL,
  db_binding   TEXT NOT NULL DEFAULT 'DB',
  table_name   TEXT NOT NULL,
  media_prefix TEXT,
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft', 'open', 'closed')),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  created_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
  paid_pack_id TEXT,
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX question_banks_cohort_slug
  ON question_banks(cohort_id, COALESCE(semester_id, ''), slug);
CREATE INDEX question_banks_cohort_status ON question_banks(cohort_id, status, created_at DESC);

-- What a student answered in a bank, and the counter the answer route reads
-- their per-bank rate from (migrations 0045 + 0054 in the old chain; the
-- fresh chain never carried either table, so a fresh instance's answer
-- route had nowhere to record an attempt).
CREATE TABLE question_bank_attempts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  bank_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  chosen TEXT NOT NULL,
  correct INTEGER NOT NULL,
  answered_at INTEGER NOT NULL
);
CREATE INDEX question_bank_attempts_user_bank ON question_bank_attempts(user_id, bank_id, answered_at DESC);
CREATE TABLE question_bank_attempt_stats (
  user_id TEXT NOT NULL,
  bank_id TEXT NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, bank_id)
);

-- ── Search ───────────────────────────────────────────────────────────────
--
-- The index is per cohort, and the FTS row is joined back to its registry row
-- for the cohort filter. `doc_key` is stable and globally unique (it carries
-- the pack uid), so a re-index of one cohort can never delete another's row —
-- the old chain's `search_docs` had no cohort at all until 0034, and the FTS
-- rebuild in the cron ran once for the whole instance.
CREATE TABLE search_docs (
  id         INTEGER PRIMARY KEY,
  cohort_id  TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id TEXT,
  doc_key    TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL,
  category   TEXT NOT NULL,
  pack_uid   TEXT NOT NULL,
  pack_title TEXT NOT NULL,
  item_id    TEXT,
  item_index INTEGER,
  lang       TEXT,
  title      TEXT NOT NULL,
  title_fold TEXT NOT NULL,
  snippet    TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
CREATE INDEX search_docs_cohort_semester_pack ON search_docs(cohort_id, semester_id, category, pack_uid);

CREATE VIRTUAL TABLE search_fts USING fts5(
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
-- Rank weights for the bounded-pool query path (migration 0066 on
-- existing instances): title matches outweigh body matches 8:2.
INSERT INTO search_fts(search_fts, rank) VALUES('rank', 'bm25(8.0, 2.0)');
CREATE VIRTUAL TABLE search_vocab USING fts5vocab(search_fts, 'row');

-- Per-cohort index state: what the cron sweeps, and what a publish marks
-- dirty. `capped_packs` bounds the index on a huge cohort.
-- `semester_id` is the '' sentinel rather than NULL: it is part of the primary
-- key, and SQLite lets a NULL sit in a primary key (only INTEGER PRIMARY KEY is
-- implicitly NOT NULL), so NULL here would allow duplicate "batch-wide" rows.
-- '' means the whole batch. No foreign key: this is index bookkeeping.
CREATE TABLE search_state (
  cohort_id       TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id     TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL,
  indexed_at      INTEGER,
  doc_count       INTEGER NOT NULL DEFAULT 0,
  dirty           INTEGER NOT NULL DEFAULT 0,
  capped_packs    INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  content_version TEXT,
  -- JSON array of the published pack uids (migration 0058 on the old
  -- chain): withdrawals are diffed against it in memory instead of a
  -- DISTINCT scan of the whole slice on every manifest write.
  published_uids  TEXT,
  PRIMARY KEY (cohort_id, semester_id, category)
);

-- ── Entitlements ─────────────────────────────────────────────────────────
--
-- Who may open which paid pack, or run which plan. A subject is a user or a
-- cohort — a cohort grant is what makes "everyone in 2027 has the plan"
-- possible without a row per student, and it is what the old chain's
-- entitlements table already supported. On this chain both subject ids are
-- validated by trigger, so a grant cannot name a cohort that does not exist
-- (the polymorphic subject is the one place a foreign key cannot reach).
CREATE TABLE entitlements (
  id           TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'cohort')),
  subject_id   TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('plan', 'pack')),
  item_key     TEXT NOT NULL CHECK (length(item_key) > 0),
  -- The cohort/semester the grant was sold for; NULL = instance-wide
  -- (the legacy shape). A scoped grant resolves only in that scope.
  cohort_id    TEXT REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id  TEXT,
  source       TEXT NOT NULL DEFAULT 'manual'
               CHECK (source IN ('manual', 'invite', 'purchase', 'import')),
  note         TEXT,
  granted_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
  granted_at   INTEGER NOT NULL,
  expires_at   INTEGER,
  revoked_at   INTEGER,
  revoked_by   TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX entitlements_subject ON entitlements(subject_type, subject_id, kind);
CREATE INDEX entitlements_item ON entitlements(kind, item_key);
CREATE UNIQUE INDEX entitlements_live_unique
  ON entitlements(subject_type, subject_id, kind, item_key, COALESCE(cohort_id, ''), COALESCE(semester_id, ''))
  WHERE revoked_at IS NULL;

CREATE TRIGGER entitlements_subject_exists
BEFORE INSERT ON entitlements
WHEN (NEW.subject_type = 'cohort' AND NOT EXISTS (SELECT 1 FROM cohorts WHERE id = NEW.subject_id))
  OR (NEW.subject_type = 'user' AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.subject_id))
BEGIN
  SELECT RAISE(ABORT, 'entitlement subject does not exist');
END;
