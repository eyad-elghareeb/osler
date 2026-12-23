-- Cohort-native scope, for instances that already exist (0044).
--
-- The scope seam (request-scope.ts / seam-identities.ts, shape B) resolves
-- every request from `user_cohorts` + `staff_grants` + `instance_settings`,
-- and the routes it brought read `announcements`, `cards`, `attempt_items`
-- and friends. Those tables were born in `migrations-fresh/` — the chain a
-- NEW instance is built from — so an instance upgraded through THIS chain
-- would meet the seam with none of them and answer 503 scope_unavailable to
-- every signed-in reader. This migration is the bridge: the same table
-- definitions as the fresh chain (copied, not paraphrased), plus the legacy
-- backfill that turns what the old chain stored into scope rows:
--
--   * every distinct `users.cohort_id` (and every cohort content was
--     published into) becomes a `cohorts` row; an id that is not a cohort
--     slug lands its users in 'default' rather than failing the migration;
--   * each user gets one live primary membership in that cohort
--     (`source = 'import'`, joined when the account was created);
--   * `users.role = 'admin'` becomes an instance-wide `instance_admin`
--     grant, and a `user_scopes` content_admin row becomes a global
--     `content_admin` grant — exactly the reach those tiers had before;
--   * live sessions stand in their owner's membership cohort;
--   * support threads take their owner's cohort (guest threads stay NULL,
--     which the seam reads as the reserved 'shared' scope).
--
-- Additive only: no table is rebuilt, no column dropped, `users.cohort_id`
-- and `users.role` stay as the legacy mirrors the admin panel still reads.
-- The fresh chain's session triggers are deliberately NOT copied: the code
-- enforces the same rule at mint time (session-scope.ts), and a trigger
-- here would also fire on session writes from older Workers during a
-- rolling deploy. R2 objects are untouched — legacy unprefixed keys are
-- the operational copy step documented in docs/cohort-tenancy.md, and
-- nothing in this file can move them.

CREATE TABLE IF NOT EXISTS cohorts (
  id            TEXT PRIMARY KEY
                CHECK (length(id) BETWEEN 1 AND 63
                       AND id GLOB '[a-z0-9]*'
                       AND id NOT GLOB '*[^a-z0-9-]*'),
  label         TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 80),
  kind          TEXT NOT NULL DEFAULT 'batch'
                CHECK (kind IN ('batch', 'group', 'instance')),
  parent_id     TEXT REFERENCES cohorts(id) ON DELETE RESTRICT,
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'archived')),
  -- Appears in the guest picker at all. A cohort an admin is still setting up
  -- is unlisted, so a guest can never land in a half-built batch.
  listed        INTEGER NOT NULL DEFAULT 1 CHECK (listed IN (0, 1)),
  -- Appears in the guest picker specifically. Separate from `listed` so an
  -- instance can show the batch to signed-in students while keeping guests out
  -- of it (an exam cohort, for instance).
  guest_open    INTEGER NOT NULL DEFAULT 1 CHECK (guest_open IN (0, 1)),
  starts_on     TEXT,
  ends_on       TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  created_by    TEXT,
  CHECK (parent_id IS NULL OR parent_id <> id)
);

CREATE INDEX IF NOT EXISTS cohorts_listed ON cohorts(listed, guest_open, status, sort_order);

CREATE INDEX IF NOT EXISTS cohorts_parent ON cohorts(parent_id);

CREATE TABLE IF NOT EXISTS semesters (
  id          TEXT PRIMARY KEY
              CHECK (length(id) BETWEEN 1 AND 63
                     AND id GLOB '[a-z0-9]*'
                     AND id NOT GLOB '*[^a-z0-9-]*'),
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  slug        TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 32),
  label       TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 80),
  starts_on   TEXT,
  ends_on     TEXT,
  status      TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active', 'archived')),
  -- The guest picker reads these two exactly as it reads a cohort's.
  listed      INTEGER NOT NULL DEFAULT 1 CHECK (listed IN (0, 1)),
  guest_open  INTEGER NOT NULL DEFAULT 1 CHECK (guest_open IN (0, 1)),
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (cohort_id, slug)
);

CREATE UNIQUE INDEX IF NOT EXISTS semesters_cohort_id ON semesters(cohort_id, id);

CREATE INDEX IF NOT EXISTS semesters_cohort_status ON semesters(cohort_id, status, sort_order);

CREATE INDEX IF NOT EXISTS semesters_listed ON semesters(listed, guest_open, status);

CREATE TABLE IF NOT EXISTS user_cohorts (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id  TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  -- What you are in this batch, not what you may administer: 'student' or
  -- 'teacher'. Privileges live in staff_grants, so a content admin who is not
  -- a student can exist, and a teacher can hold two different roles in two
  -- batches without a second account.
  role       TEXT NOT NULL DEFAULT 'student'
             CHECK (role IN ('student', 'teacher')),
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  source     TEXT NOT NULL DEFAULT 'manual'
             CHECK (source IN ('manual', 'invite', 'import', 'self')),
  joined_at  INTEGER NOT NULL,
  left_at    INTEGER,
  granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (user_id, cohort_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS user_cohorts_one_primary
  ON user_cohorts(user_id) WHERE is_primary = 1 AND left_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS user_cohorts_one_live
  ON user_cohorts(user_id) WHERE left_at IS NULL;

CREATE INDEX IF NOT EXISTS user_cohorts_cohort_role ON user_cohorts(cohort_id, role) WHERE left_at IS NULL;

CREATE TABLE IF NOT EXISTS user_semesters (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE RESTRICT,
  joined_at   INTEGER NOT NULL,
  left_at     INTEGER,
  PRIMARY KEY (user_id, semester_id)
);

CREATE INDEX IF NOT EXISTS user_semesters_semester ON user_semesters(semester_id, left_at);

CREATE TABLE IF NOT EXISTS staff_grants (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id  TEXT REFERENCES cohorts(id) ON DELETE CASCADE,
  -- 'teacher' is NOT here: teaching is a membership role (what you are in the
  -- batch), not a privilege. A teacher who needs admin powers gets a grant.
  role       TEXT NOT NULL
             CHECK (role IN ('instance_admin', 'batch_admin', 'content_admin')),
  granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  note       TEXT,
  CHECK (role <> 'instance_admin' OR cohort_id IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS staff_grants_live
  ON staff_grants(user_id, COALESCE(cohort_id, ''), role) WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS staff_grants_cohort ON staff_grants(cohort_id, role) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS instance_settings (
  id                     INTEGER PRIMARY KEY CHECK (id = 1),
  access_mode            TEXT NOT NULL DEFAULT 'open'
                         CHECK (access_mode IN ('open', 'invite')),
  guests                 TEXT NOT NULL DEFAULT 'open'
                         CHECK (guests IN ('open', 'closed')),
  requests_open          INTEGER NOT NULL DEFAULT 0 CHECK (requests_open IN (0, 1)),
  require_email          INTEGER NOT NULL DEFAULT 0 CHECK (require_email IN (0, 1)),
  require_email_verified INTEGER NOT NULL DEFAULT 0 CHECK (require_email_verified IN (0, 1)),
  -- How long a guest credential may keep renewing itself once `guests` is
  -- closed. Null = the built-in default (180 days). A live credential is what
  -- keeps a device that is already inside working after the door shuts; an
  -- unbounded renewal would be a permanent key.
  guest_renewal_days     INTEGER,
  -- Bumping this kills every guest and media token at once.
  guest_epoch            INTEGER NOT NULL DEFAULT 0,

  -- Video backend for the whole instance: the R2 bucket it already has, or
  -- Cloudflare Stream on the owner's own account. Optional: an instance that
  -- never touches these columns serves video from R2 exactly as before, and
  -- 'stream' with no API token simply means video is off (see 0006_media.sql).
  -- The Stream API TOKEN is not here on purpose: it is the Worker secret
  -- STREAM_API_TOKEN, because a database row is readable by every admin screen
  -- and every backup. Account id and customer subdomain are not secrets — they
  -- appear in public playback URLs.
  video_provider         TEXT NOT NULL DEFAULT 'r2'
                         CHECK (video_provider IN ('r2', 'stream')),
  stream_account_id      TEXT,
  stream_customer_code   TEXT,
  updated_at             INTEGER NOT NULL,
  updated_by             TEXT REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS cards (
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

CREATE INDEX IF NOT EXISTS cards_due ON cards(user_id, due_at) WHERE suspended = 0;

CREATE INDEX IF NOT EXISTS cards_semester_due ON cards(user_id, cohort_id, semester_id, due_at) WHERE suspended = 0;

CREATE INDEX IF NOT EXISTS cards_cohort_source ON cards(cohort_id, pack_uid, item_id);

CREATE INDEX IF NOT EXISTS cards_cohort_due ON cards(cohort_id, due_at);

CREATE TABLE IF NOT EXISTS card_reviews (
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

CREATE UNIQUE INDEX IF NOT EXISTS card_reviews_client_id
  ON card_reviews(user_id, client_review_id) WHERE client_review_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS card_reviews_card ON card_reviews(card_id, reviewed_at DESC);

CREATE INDEX IF NOT EXISTS card_reviews_cohort_time ON card_reviews(cohort_id, reviewed_at DESC);

CREATE TABLE IF NOT EXISTS attempt_items (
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

CREATE INDEX IF NOT EXISTS attempt_items_user_time ON attempt_items(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS attempt_items_scope_item ON attempt_items(cohort_id, semester_id, pack_uid, item_id);

CREATE INDEX IF NOT EXISTS attempt_items_scope_time ON attempt_items(cohort_id, semester_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pack_scores (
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

CREATE INDEX IF NOT EXISTS pack_scores_scope_pack ON pack_scores(cohort_id, semester_id, pack_uid);

CREATE TABLE IF NOT EXISTS score_buckets (
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  semester_id TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('pack', 'exam')),
  item_key    TEXT NOT NULL,
  bucket      INTEGER NOT NULL CHECK (bucket BETWEEN 0 AND 9),
  n           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cohort_id, semester_id, source, item_key, bucket),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS apkg_exports (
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

CREATE INDEX IF NOT EXISTS apkg_exports_user ON apkg_exports(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS apkg_exports_pending ON apkg_exports(status) WHERE status IN ('queued', 'building');

CREATE TABLE IF NOT EXISTS announcements (
  id           TEXT PRIMARY KEY,
  cohort_id    TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  -- NULL = the whole batch; otherwise one semester of it.
  semester_id  TEXT,
  title        TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  body_md      TEXT NOT NULL,
  level        TEXT NOT NULL DEFAULT 'info'
               CHECK (level IN ('info', 'important', 'exam')),
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft', 'published', 'archived')),
  pinned       INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  publish_at   INTEGER,
  expires_at   INTEGER,
  created_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS announcements_cohort_live
  ON announcements(cohort_id, semester_id, status, publish_at DESC);

CREATE INDEX IF NOT EXISTS announcements_due ON announcements(publish_at)
  WHERE status = 'draft' AND publish_at IS NOT NULL;

-- Columns the seam reads on tables the old chain already has.
ALTER TABLE users ADD COLUMN semester_id TEXT REFERENCES semesters(id) ON DELETE RESTRICT;
ALTER TABLE sessions ADD COLUMN active_cohort_id TEXT REFERENCES cohorts(id) ON DELETE RESTRICT;
ALTER TABLE support_threads ADD COLUMN cohort_id TEXT REFERENCES cohorts(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS sessions_cohort ON sessions(active_cohort_id);

-- The reserved instance cohort and the policy row, as the fresh chain seeds
-- them. 'default' is the legacy single-cohort batch every pre-cohort row
-- already names.
INSERT OR IGNORE INTO cohorts (id, label, kind, listed, guest_open, created_at, updated_at)
VALUES ('shared', 'All cohorts', 'instance', 0, 0, 0, 0);
INSERT OR IGNORE INTO cohorts (id, label, kind, listed, guest_open, created_at, updated_at)
VALUES ('default', 'Default', 'batch', 1, 1, 0, 0);
INSERT OR IGNORE INTO instance_settings (id, updated_at) VALUES (1, 0);

-- A cohort row for every slug the legacy data names. The GLOB pair is the
-- cohorts.id CHECK, repeated so a non-slug legacy value is skipped here and
-- its users fall back to 'default' below instead of aborting the upgrade.
INSERT OR IGNORE INTO cohorts (id, label, kind, listed, guest_open, created_at, updated_at)
SELECT DISTINCT cohort_id, cohort_id, 'batch', 1, 1, 0, 0 FROM (
  SELECT cohort_id FROM users
  UNION SELECT cohort_id FROM content_objects
  UNION SELECT cohort_id FROM invites
)
WHERE cohort_id IS NOT NULL
  AND length(cohort_id) BETWEEN 1 AND 63
  AND cohort_id GLOB '[a-z0-9]*'
  AND cohort_id NOT GLOB '*[^a-z0-9-]*'
  AND cohort_id <> 'shared';

-- One live primary membership per user, in the cohort the legacy column
-- names when that cohort exists, else 'default'.
INSERT OR IGNORE INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at)
SELECT u.id,
       CASE WHEN c.id IS NOT NULL AND c.id <> 'shared' THEN c.id ELSE 'default' END,
       'student', 1, 'import', u.created_at
FROM users u
LEFT JOIN cohorts c ON c.id = u.cohort_id;

-- Legacy tiers become grants with the same reach they had: global.
INSERT OR IGNORE INTO staff_grants (id, user_id, cohort_id, role, granted_at, note)
SELECT 'legacy-admin-' || id, id, NULL, 'instance_admin', created_at,
       'backfilled from users.role by 0044'
FROM users WHERE role = 'admin';
INSERT OR IGNORE INTO staff_grants (id, user_id, cohort_id, role, granted_at, note)
SELECT 'legacy-content-admin-' || user_id, user_id, NULL, 'content_admin',
       granted_at, 'backfilled from user_scopes by 0044'
FROM user_scopes WHERE scope = 'content_admin';

-- Live sessions stand in their owner's batch; support threads take it too.
UPDATE sessions
SET active_cohort_id = (
  SELECT cohort_id FROM user_cohorts
  WHERE user_id = sessions.user_id AND left_at IS NULL
  ORDER BY is_primary DESC LIMIT 1
)
WHERE active_cohort_id IS NULL;
UPDATE support_threads
SET cohort_id = (
  SELECT cohort_id FROM user_cohorts
  WHERE user_id = support_threads.user_id AND left_at IS NULL
  ORDER BY is_primary DESC LIMIT 1
)
WHERE cohort_id IS NULL AND user_id IS NOT NULL;

-- The search index is per semester now (search-index.ts): documents carry
-- the semester slice they belong to (NULL = batch-wide), and the state
-- row is keyed by it ('' = batch-wide, the fresh chain's sentinel). The
-- incremental tables predate both columns, and every write that names
-- them fails silently into a stale index, so they land here.
ALTER TABLE search_docs ADD COLUMN semester_id TEXT;
CREATE INDEX IF NOT EXISTS search_docs_cohort_semester_pack
  ON search_docs(cohort_id, semester_id, category, pack_uid);
CREATE TABLE search_state_semester (
  cohort_id TEXT NOT NULL DEFAULT 'default',
  semester_id TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  indexed_at INTEGER,
  doc_count INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  content_version TEXT,
  capped_packs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cohort_id, semester_id, category)
);
INSERT INTO search_state_semester
  (cohort_id, semester_id, category, indexed_at, doc_count, dirty, last_error, content_version, capped_packs)
SELECT cohort_id, '', category, indexed_at, doc_count, dirty, last_error, content_version, capped_packs
FROM search_state;
DROP TABLE search_state;
ALTER TABLE search_state_semester RENAME TO search_state;
