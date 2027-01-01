-- 0001_identity_and_cohorts.sql — the cohort-native baseline, part 1 of 7.
--
-- ============================================================================
-- DO NOT RUN THIS AGAINST AN EXISTING INSTANCE.
--
-- This baseline is for a NEW, EMPTY instance. It does NOT upgrade the current
-- `migrations/` chain and it is never applied to a database that ran it. Run it
-- against one and you get TWO OF EVERYTHING — a second `users`, a second
-- `cards`, a second `cohorts` beside the old tables, half of them populated and
-- half of them empty, with nothing in the code that knows which is which. That
-- is the worst outcome available on this branch, and it is one command away.
--
-- A fresh instance is created with `migrations_dir = "migrations-fresh"` and
-- every table below is created from nothing. There is no import from an older
-- instance either: the new one is built empty and content is published into it.
-- See docs/cohort-native-schema.md.
-- ============================================================================
--
-- THE ONE RULE THIS CHAIN ENFORCES
-- A cohort is a tenant, and it is a real row. Every cohort-owned table carries
--   cohort_id TEXT NOT NULL REFERENCES cohorts(id)
-- so a cohort id that does not exist cannot be written anywhere, by any code
-- path, including one written next year. The old chain carried the cohort as
-- free text in eight places (users, exams, invites, content_objects,
-- search_docs, question_banks, content_edit_events, entitlements) while the
-- tenant layer required a lowercase slug — so "Cardiology 2027" was a valid
-- invite cohort and an invalid tenant cohort, and the two silently disagreed.
-- On this chain the registry is the only way to spell a cohort.
--
-- There is no `default` cohort. The old chain's `default` is the single-tenant
-- escape hatch: on it, tenant.ts lets ANY student read ANY content
-- (`studentCohortAllowed` returns true when the request cohort is `default`),
-- and every unmapped host resolves to it. That is exactly the line that
-- collapses when two cohorts share one host, so it does not exist here. An
-- instance is seeded with one real cohort at install (see the bottom of this
-- file) and every row names one.

PRAGMA foreign_keys = ON;

-- ── The cohort registry ──────────────────────────────────────────────────
--
-- `id` is the slug that appears in storage prefixes (`tenants/<id>/…`), cache
-- keys and URLs, so it is constrained to what is unambiguous there:
-- lowercase letters, digits and dashes. The CHECK is the schema half of the
-- rule above; the old chain validated this in TypeScript only, on the tenant
-- side, and nothing validated it on the column.
--
-- A COHORT IS A BATCH. It is the tenant and the membership unit: a student
-- belongs to exactly one, and that is where their progress, exams and reports
-- hang. `kind` only distinguishes a batch from the reserved `instance` row and
-- from a grouping row.
--
-- A SEMESTER IS NOT A COHORT. It is a content scope inside one batch (year 4
-- holds semester 7 and semester 8, and their content is different), and it
-- lives in the `semesters` table below. `parent_id` groups cohorts for admin
-- screens and reports only; it grants no content either way.
--
-- `listed` and `guest_open` are the two switches the guest picker reads.
-- `status = 'archived'` keeps a finished cohort's rows (content, exams,
-- attempts, cards) intact and read-only while taking it out of every picker.
CREATE TABLE cohorts (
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
CREATE INDEX cohorts_listed ON cohorts(listed, guest_open, status, sort_order);
CREATE INDEX cohorts_parent ON cohorts(parent_id);

-- ── Semesters: a content scope inside a batch ────────────────────────────
--
-- Not a tenant and not a membership: a semester is where the teaching content
-- lives, inside one batch. A student is in one at a time (`users.semester_id`)
-- and their history of them is `user_semesters` below.
--
-- The unique index on (cohort_id, id) exists so every table that carries both
-- columns can declare
--     FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id)
-- which is what makes "this content points at a semester in a different batch"
-- a database error instead of a query that silently returns nothing. A NULL
-- semester means the whole batch, and a composite foreign key with a NULL
-- component is not enforced — which is exactly the behaviour wanted.
CREATE TABLE semesters (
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
CREATE UNIQUE INDEX semesters_cohort_id ON semesters(cohort_id, id);
CREATE INDEX semesters_cohort_status ON semesters(cohort_id, status, sort_order);
CREATE INDEX semesters_listed ON semesters(listed, guest_open, status);

-- The instance-wide content cohort.
--
-- Some content is not a batch's: the college library, the shared question
-- bank, the announcements everyone sees. Rather than a nullable cohort column
-- (which every query would then have to handle, and one of them would forget),
-- instance-wide content belongs to this one reserved cohort. Readers see their
-- own cohort plus this one; writers are staff only. It is `kind = 'instance'`
-- and unlisted, so it never shows up as a batch anywhere in the admin or the
-- picker. Seeded below.
--
-- If the college turns out to need no shared content at all, the row stays and
-- simply holds nothing — the read clause is the same either way.

-- ── Accounts ─────────────────────────────────────────────────────────────
--
-- A user is an identity, not a tenant member. Which cohort(s) a user belongs
-- to lives in user_cohorts, and that is what makes a teacher or an admin
-- spanning several batches possible without a second account. `cohort_id` is
-- deliberately NOT a column here: one column cannot hold a membership.
--
-- Privileges are NOT on this table. Who may administer which batch lives in
-- `staff_grants` below, because a role is bound to a batch and a column cannot
-- be. This replaces the old chain's `users.role` + `user_scopes` pair, which
-- could only ever describe one global scope set, and the fresh chain's first
-- draft, which had a global `is_instance_admin` flag next to per-cohort roles —
-- two sources of truth for the same question.
CREATE TABLE users (
  id                TEXT PRIMARY KEY,
  username          TEXT NOT NULL COLLATE NOCASE UNIQUE,
  email             TEXT COLLATE NOCASE UNIQUE,
  -- Null until verified. With instance_settings.require_email_verified = 1 an
  -- account with a null here may sign in but reads nothing past the
  -- verification screen; see email_verify_tokens below.
  email_verified_at INTEGER,
  display_name      TEXT NOT NULL,
  password_hash     TEXT NOT NULL,
  password_salt     TEXT NOT NULL,
  has_password      INTEGER NOT NULL DEFAULT 1 CHECK (has_password IN (0, 1)),
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'suspended')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  -- Per-user AI key, unchanged from the old chain: an instance that runs on a
  -- shared key leaves this null, and plan-limits.ts falls back to the
  -- instance key.
  gemini_api_key    TEXT,
  gemini_model      TEXT,
  gemini_max_wait   INTEGER,
  -- The semester the student is in right now, or NULL before one is chosen.
  -- A pointer, not a membership: it moves as they progress, and it must be a
  -- semester inside the batch they belong to (enforced by the trigger below).
  semester_id       TEXT REFERENCES semesters(id) ON DELETE RESTRICT,
  CHECK (email IS NOT NULL OR has_password = 1)
);
CREATE INDEX users_email ON users(email);

-- Membership: who belongs to which cohort, in what role.
--
-- `is_primary` is the cohort a session starts in and the one an invite or an
-- admin assignment defaults to. The partial unique index allows exactly one
-- live primary membership per user, so "which cohort am I in" always has one
-- answer for the routes that need one, while a second membership is legal.
--
-- `left_at` retires a membership without deleting it: a student who repeats a
-- year keeps their history in the old cohort (attempts, cards, reviews) and
-- their access ends, which is not the same thing as their rows disappearing.
CREATE TABLE user_cohorts (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id  TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  -- The semester enrolment lands in, or NULL for the whole batch. The
  -- composite check (this semester belongs to this cohort) is enforced at
  -- mint and enrolment time in the Worker, like the legacy chain.
  semester_id TEXT REFERENCES semesters(id) ON DELETE RESTRICT,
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
CREATE UNIQUE INDEX user_cohorts_one_primary
  ON user_cohorts(user_id) WHERE is_primary = 1 AND left_at IS NULL;
-- ONE LIVE MEMBERSHIP PER ACCOUNT. A cohort is a batch and a person belongs to
-- one; moving batch closes the old row (left_at) rather than adding a second.
-- `is_primary` survives only because a move leaves history rows behind and one
-- of them was primary.
CREATE UNIQUE INDEX user_cohorts_one_live
  ON user_cohorts(user_id) WHERE left_at IS NULL;
CREATE INDEX user_cohorts_cohort_role ON user_cohorts(cohort_id, role) WHERE left_at IS NULL;

-- The semesters a student has been in. HISTORY, NOT MEMBERSHIP: no role, no
-- permission, no cohort. It exists for two questions only — "may this student
-- open that past semester" and "show me last semester" — and nothing may read
-- it to decide anything else. Access to a semester is: the URL asks, this
-- answers.
CREATE TABLE user_semesters (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE RESTRICT,
  joined_at   INTEGER NOT NULL,
  left_at     INTEGER,
  PRIMARY KEY (user_id, semester_id)
);
CREATE INDEX user_semesters_semester ON user_semesters(semester_id, left_at);

-- ── Staff grants: a role bound to a batch, and one global role above it ──
--
-- The failure this table exists to prevent is an endpoint that checks the role
-- and forgets the scope. It looks like it works, and the leak comes out of
-- exactly one place. So the scope is not an attribute of the person; it is part
-- of the grant, and there is one guard that resolves it (staffScope in
-- cohort-context.ts) which every read and every write goes through.
--
-- `cohort_id NULL` means EVERY batch: the global role. `instance_admin` may only
-- be global, which the CHECK below enforces, because a batch-level instance
-- admin is a contradiction. Every other role is either per batch or global.
--
-- Grants are separate from membership on purpose:
--   * a content admin need not be a student of the batch they administer;
--   * one person can be a content admin in 2026 and a teacher in 2027;
--   * revoking a grant does not remove a membership, and removing a membership
--     does not silently drop privileges (the coupling that makes membership
--     roles a bad place for this).
-- A grant is never widened by its holder: creating or extending one requires a
-- live grant that already covers the target batch and the role.
CREATE TABLE staff_grants (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id  TEXT REFERENCES cohorts(id) ON DELETE CASCADE,
  -- NULL = the whole batch; otherwise ONE semester of it (0073). A
  -- semester-bound grant runs that semester only.
  semester_id TEXT,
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
CREATE UNIQUE INDEX staff_grants_live
  ON staff_grants(user_id, COALESCE(cohort_id, ''), COALESCE(semester_id, ''), role) WHERE revoked_at IS NULL;
CREATE INDEX staff_grants_cohort ON staff_grants(cohort_id, role) WHERE revoked_at IS NULL;
CREATE INDEX staff_grants_semester ON staff_grants(cohort_id, semester_id, role) WHERE revoked_at IS NULL;

-- ── Sessions: the cohort a request acts in ───────────────────────────────
--
-- The active cohort is on the SESSION, not on the user and not in the JWT.
-- Two reasons: someone who works in more than one batch (a teacher, an admin)
-- switches between them without a second account — their other batches come
-- from `staff_grants`, since an account has one live membership — and a switch
-- is one UPDATE that takes effect on the next request instead of waiting for a
-- token to expire. The JWT keeps carrying `sub` and `sid` only, so a stale
-- token can never pin a cohort.
--
-- The two triggers are the database half of the membership rule: a session
-- cannot point at a cohort the user does not belong to, and a membership
-- cannot be deleted out from under a live session. Without them a code path
-- that forgets to check would mint a session into a cohort its user cannot
-- read, which is a cross-tenant read with an innocent-looking bug report.
--
-- NULL is legal, and only for someone who answers to the whole instance. An
-- instance admin who belongs to no batch has to be able to sign in, and a
-- NOT NULL column would have forced a fake membership into some batch to
-- satisfy it — a membership that then grants real reads. So the column is
-- nullable and the rule is stated instead: a session stands in a batch you
-- belong to, or nowhere because you answer to every batch. Both triggers
-- enforce both halves.
CREATE TABLE sessions (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_cohort_id TEXT REFERENCES cohorts(id) ON DELETE RESTRICT,
  -- The semester this session switched to inside its active cohort (an
  -- open one: enrolled or approved). The student's own pointer, distinct
  -- from users.semester_id, which staff alone move. NULL = enrolled.
  active_semester_id TEXT REFERENCES semesters(id) ON DELETE SET NULL,
  token_hash       TEXT NOT NULL UNIQUE,
  expires_at       INTEGER NOT NULL,
  created_at       INTEGER NOT NULL,
  revoked_at       INTEGER,
  user_agent       TEXT,
  last_seen_at     INTEGER
);
CREATE INDEX sessions_user_active ON sessions(user_id, revoked_at, expires_at, created_at);

CREATE TRIGGER sessions_cohort_membership_insert
BEFORE INSERT ON sessions
WHEN NEW.active_cohort_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM user_cohorts
   WHERE user_id = NEW.user_id AND cohort_id = NEW.active_cohort_id AND left_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'sessions.active_cohort_id is not a live membership');
END;

CREATE TRIGGER sessions_cohort_membership_update
BEFORE UPDATE OF active_cohort_id ON sessions
WHEN NEW.active_cohort_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM user_cohorts
   WHERE user_id = NEW.user_id AND cohort_id = NEW.active_cohort_id AND left_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'sessions.active_cohort_id is not a live membership');
END;

-- The other half: no batch is a privilege, not an oversight.
CREATE TRIGGER sessions_cohort_global_insert
BEFORE INSERT ON sessions
WHEN NEW.active_cohort_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM staff_grants
   WHERE user_id = NEW.user_id AND cohort_id IS NULL AND revoked_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'a session with no batch needs a global grant');
END;

CREATE TRIGGER sessions_cohort_global_update
BEFORE UPDATE OF active_cohort_id ON sessions
WHEN NEW.active_cohort_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM staff_grants
   WHERE user_id = NEW.user_id AND cohort_id IS NULL AND revoked_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'a session with no batch needs a global grant');
END;

-- The switched-to semester must belong to the session's active cohort:
-- a pointer naming another batch's semester is a scope the seam would
-- have to refuse on every request, so it cannot be written at all.
CREATE TRIGGER sessions_semester_in_active_cohort_insert
BEFORE INSERT ON sessions
WHEN NEW.active_semester_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM semesters
   WHERE id = NEW.active_semester_id AND cohort_id = NEW.active_cohort_id
)
BEGIN
  SELECT RAISE(ABORT, 'sessions.active_semester_id is not in the active cohort');
END;

CREATE TRIGGER sessions_semester_in_active_cohort_update
BEFORE UPDATE OF active_cohort_id, active_semester_id ON sessions
WHEN NEW.active_semester_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM semesters
   WHERE id = NEW.active_semester_id AND cohort_id = NEW.active_cohort_id
)
BEGIN
  SELECT RAISE(ABORT, 'sessions.active_semester_id is not in the active cohort');
END;

CREATE TRIGGER user_cohorts_keep_active_session
BEFORE DELETE ON user_cohorts
WHEN EXISTS (
  SELECT 1 FROM sessions
   WHERE user_id = OLD.user_id AND active_cohort_id = OLD.cohort_id AND revoked_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'cohort membership backs a live session');
END;

-- The semester pointer has to be a semester in the student's own batch.
-- Without this a typo in an admin screen points a student at another year's
-- semester 7, and every read of that semester's content looks legitimate.
--
-- It fires on UPDATE rather than INSERT on purpose: an account is created
-- before its membership (and an invite creates both), so the semester is set
-- in a second statement once the membership exists.
CREATE TRIGGER users_semester_in_membership
BEFORE UPDATE OF semester_id ON users
WHEN NEW.semester_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1
     FROM semesters s
     JOIN user_cohorts uc ON uc.cohort_id = s.cohort_id AND uc.user_id = NEW.id AND uc.left_at IS NULL
    WHERE s.id = NEW.semester_id
 )
BEGIN
  SELECT RAISE(ABORT, 'users.semester_id is not a semester in this user''s batch');
END;

CREATE TABLE refresh_tokens (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  session_id  TEXT,
  family_id   TEXT,
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  revoked_at  INTEGER,
  user_agent  TEXT
);
CREATE INDEX refresh_tokens_user ON refresh_tokens(user_id, revoked_at);
CREATE INDEX refresh_tokens_family ON refresh_tokens(family_id, revoked_at);

CREATE TABLE password_reset_tokens (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX password_reset_active ON password_reset_tokens(user_id, expires_at);

-- Email verification: ONE token, TWO entry points.
--
-- The mail carries a link and the same string as a code to type. There is one
-- row, one hash, one consume path (`used_at` + `attempts`), so a code typed on
-- the phone and a link opened on the laptop are the same token and a second
-- attempt with either is a replay.
--
-- The string is a Crockford base32 code (the invite alphabet), not a 32-byte
-- URL token, because it has to be typeable; 8 groups of 4 is 80 bits, which is
-- why a plain SHA-256 is enough and why `attempts` can be small. The old
-- chain's email_verify_tokens carried a long link token and a separate
-- login_codes row with purpose 'verify_address' — two tables for one idea.
--
-- `email` is stored beside the row so a link opened after the address changed
-- verifies the address it was sent to, not whatever the account holds now.
CREATE TABLE email_verify_tokens (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      TEXT NOT NULL COLLATE NOCASE,
  code_hash  TEXT NOT NULL UNIQUE,
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX email_verify_active ON email_verify_tokens(user_id, expires_at);

-- Sign-in by emailed code (no password). One row per issued code; `purpose`
-- is 'login' only now that verification has its own table.
CREATE TABLE login_codes (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     TEXT NOT NULL DEFAULT 'login' CHECK (purpose IN ('login')),
  code_hash   TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  expires_at  INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX login_codes_active ON login_codes(user_id, expires_at);

CREATE TABLE auth_identities (
  provider         TEXT NOT NULL CHECK (provider IN ('google')),
  provider_subject TEXT NOT NULL,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_email   TEXT,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_subject)
);
CREATE INDEX auth_identities_user ON auth_identities(user_id);

-- OAuth state carries the invite it arrived with, so a Google sign-up through
-- an invite link lands in the invite's cohort exactly as a password sign-up
-- does. It also carries the batch/semester a new student picked on the
-- register form (0071 on the upgraded chain), re-checked at the callback.
CREATE TABLE oauth_states (
  state       TEXT PRIMARY KEY,
  nonce       TEXT NOT NULL,
  return_to   TEXT NOT NULL,
  invite_id   TEXT REFERENCES invites(id) ON DELETE SET NULL,
  signup_cohort_id   TEXT,
  signup_semester_id TEXT,
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE auth_handoffs (
  id          TEXT PRIMARY KEY,
  ticket_hash TEXT NOT NULL UNIQUE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER,
  created_at  INTEGER NOT NULL
);

CREATE TABLE login_failures (
  identifier   TEXT NOT NULL,
  ip           TEXT NOT NULL,
  failures     INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (identifier, ip)
);
CREATE INDEX login_failures_locked ON login_failures(locked_until);

-- ── The instance's access policy ─────────────────────────────────────────
--
-- One row, and it is the ONLY authority. The old chain read `worker.access`
-- out of the R2 config document, which meant the admin app had to publish a
-- config file to close the door — and a typo in that file is a running
-- instance's access rule. Here the switch is a row an admin flips, the config
-- document keeps site/theme/engines, and a missing row falls back to the
-- defaults below.
--
-- The two switches he asked for are independent:
--   access_mode = 'open'   → anyone may create an account
--   access_mode = 'invite' → only an invite creates an account
--   guests = 'open'        → a guest credential may be minted (cohort picker)
--   guests = 'closed'      → guests refused; a live credential keeps renewing
--                            until guest_renewal_days, then stops
--
-- The three named states in the product are combinations of these two, not a
-- third enum:
--   guests + accounts : open   + open
--   guests only       : invite + open    (account creation closed, no invites needed)
--   invite only       : invite + closed
-- and the fourth (open + closed) is legal and means "accounts, no guests".
--
-- require_email / require_email_verified: collection and proof are separate
-- switches on purpose. `require_email` refuses an account with no address;
-- `require_email_verified` refuses everything past the verification screen
-- until the address is proven. Turning verification on later is a row update,
-- never a migration — the tables it needs are already here.
CREATE TABLE instance_settings (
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
INSERT INTO instance_settings (id, updated_at) VALUES (1, 0);

-- ── Invites: the link carries the cohort ─────────────────────────────────
--
-- In invite mode the invite is the whole decision: it names the cohort and the
-- role, and the account it creates lands there with no picker and no way for
-- the client to ask for a different cohort. `cohort_id` is NOT NULL with a
-- foreign key, so an invite cannot name a cohort that does not exist — the
-- old chain's 1–80 characters of free text is gone.
--
-- `role` is here for the same reason: a link that makes a teacher should say
-- so, rather than making a student an admin later by hand.
CREATE TABLE invites (
  id         TEXT PRIMARY KEY,
  code_hash  TEXT NOT NULL UNIQUE,
  code_hint  TEXT NOT NULL,
  cohort_id  TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  -- The semester enrolment lands in, or NULL for the whole batch. The
  -- composite check (this semester belongs to this cohort) is enforced at
  -- mint and enrolment time in the Worker, like the legacy chain.
  semester_id TEXT REFERENCES semesters(id) ON DELETE RESTRICT,
  -- What you are in this batch, not what you may administer: 'student' or
  -- 'teacher'. Privileges live in staff_grants, so a content admin who is not
  -- a student can exist, and a teacher can hold two different roles in two
  -- batches without a second account.
  role       TEXT NOT NULL DEFAULT 'student'
             CHECK (role IN ('student', 'teacher')),
  note       TEXT,
  max_uses   INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  uses       INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
  expires_at INTEGER,
  revoked_at INTEGER,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  CHECK (uses <= max_uses)
);
CREATE INDEX invites_active ON invites(revoked_at, expires_at);
CREATE INDEX invites_cohort ON invites(cohort_id);
CREATE INDEX invites_semester ON invites(semester_id);

-- One row per account an invite produced, with the cohort and role it granted
-- snapshotted: the invite can be edited or revoked later, and the audit trail
-- still says what this person actually received.
CREATE TABLE invite_uses (
  id         TEXT PRIMARY KEY,
  invite_id  TEXT NOT NULL REFERENCES invites(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  cohort_id  TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  role       TEXT NOT NULL,
  used_at    INTEGER NOT NULL,
  UNIQUE (invite_id, user_id)
);
CREATE INDEX invite_uses_invite ON invite_uses(invite_id);

-- "Request access": the person who arrives at a private instance without a
-- code. `cohort_id` is the batch they asked for (the picker is shown on the
-- request form too, so the admin knows who to invite where); the invite the
-- admin mints is what actually decides.
CREATE TABLE access_requests (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL COLLATE NOCASE,
  cohort_id   TEXT REFERENCES cohorts(id) ON DELETE SET NULL,
  note        TEXT,
  status      TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'approved', 'declined')),
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER,
  decided_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  invite_id   TEXT REFERENCES invites(id) ON DELETE SET NULL
);
CREATE INDEX access_requests_status ON access_requests(status, created_at DESC);

-- ── Guests ───────────────────────────────────────────────────────────────
--
-- A guest credential is a signed claim, not a row (no D1 write per guest, and
-- no row budget spent on anonymous traffic). Its cohort is the `coh` claim,
-- and on this chain it is minted only from the picker: the client asks
-- GET /v1/cohorts for the listed set, then POST /v1/guest/token {cohort}.
-- The server refuses a cohort that is not listed + guest_open + active, so the
-- picker cannot be used to mint a credential into a hidden batch.
--
-- guest_presence is the one table guests write. It carries the cohort so the
-- admin's live view can say "12 guests reading 2027 content" without parsing
-- tokens.
CREATE TABLE guest_presence (
  aid            TEXT PRIMARY KEY,
  cohort_id      TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  display_name   TEXT NOT NULL,
  first_seen_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  report_count   INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX guest_presence_last_seen ON guest_presence(last_seen_at DESC);

-- ── Seed ─────────────────────────────────────────────────────────────────
--
-- The shared (instance-wide) cohort is the only row this chain seeds. It is
-- not a batch: nothing can be a member of it, it never appears in a picker,
-- and it exists so "content everyone sees" has an owner.
--
-- The first REAL batch is created by the setup wizard, together with the first
-- admin's membership in it — a batch is a decision (its label, its term), not
-- a migration. Nothing in the code may assume a cohort called `default`
-- exists; that assumption is what this chain is here to remove.
INSERT INTO cohorts (id, label, kind, status, listed, guest_open, sort_order, created_at, updated_at)
VALUES ('shared', 'All cohorts', 'instance', 'active', 0, 0, 0, 0, 0);
