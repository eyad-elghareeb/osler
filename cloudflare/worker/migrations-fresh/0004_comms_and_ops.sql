-- 0004_comms_and_ops.sql — the cohort-native baseline, part 4 of 6.
--
-- Announcements (item 5), plus the instance plumbing every deployment needs:
-- audit, API tokens, support, webhooks, deletion, email log, counters and
-- analytics. Where a table is genuinely instance-wide (audit of a cohort
-- creation, an MCP token that reads every cohort) its cohort column is
-- NULLABLE and NULL means "instance-wide", which is a deliberate, readable
-- exception to the NOT NULL rule the tenant tables follow. Where a table is a
-- cohort's (an announcement, a support thread) the column is NOT NULL.

PRAGMA foreign_keys = ON;

-- ── Announcements ────────────────────────────────────────────────────────
--
-- The old chain had no table: a broadcast was one JSON file at
-- content-files/notifications/announcements.json, rewritten by the admin,
-- served off the content route with a 60-second edge TTL, and "seen" was a
-- list of ids inside each device's settings sync document. That worked for one
-- cohort and one author; it cannot express "this is for 2027 only", cannot
-- tell an admin who has seen it, and re-uploads the whole list to add one
-- line.
--
-- Here an announcement is a row with a cohort (or `shared`), a publish window
-- and a level. `announcement_reads` is the seen state for accounts; a guest
-- keeps its own list on the device, exactly as today.
CREATE TABLE announcements (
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
CREATE INDEX announcements_cohort_live
  ON announcements(cohort_id, semester_id, status, publish_at DESC);
CREATE INDEX announcements_due ON announcements(publish_at)
  WHERE status = 'draft' AND publish_at IS NOT NULL;

CREATE TABLE announcement_reads (
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  announcement_id TEXT NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  seen_at         INTEGER NOT NULL,
  dismissed_at    INTEGER,
  PRIMARY KEY (user_id, announcement_id)
);

-- ── Audit ────────────────────────────────────────────────────────────────
--
-- `cohort_id` is nullable: an audit row about a cohort itself (created,
-- archived) or about the instance policy belongs to no cohort, and inventing
-- one would be a lie in the one table that must not lie. The hash chain is
-- unchanged from the old chain.
CREATE TABLE admin_audit (
  id         TEXT PRIMARY KEY,
  actor_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id  TEXT REFERENCES cohorts(id) ON DELETE SET NULL,
  action     TEXT NOT NULL,
  target_id  TEXT,
  detail     TEXT,
  created_at INTEGER NOT NULL,
  prev_hash  TEXT,
  row_hash   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX admin_audit_actor ON admin_audit(actor_id, created_at DESC);
CREATE INDEX admin_audit_recent ON admin_audit(created_at DESC);
CREATE INDEX admin_audit_cohort ON admin_audit(cohort_id, created_at DESC);
CREATE INDEX admin_audit_chain ON admin_audit(created_at DESC) WHERE row_hash != '';

-- ── API tokens (MCP) ─────────────────────────────────────────────────────
--
-- `cohort_id` NULL means the token reads every cohort (an instance admin's
-- authoring token). A token pinned to a cohort is what a content admin for one
-- batch should get, so an MCP tool call cannot touch another batch's content
-- by accident.
CREATE TABLE api_tokens (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id    TEXT REFERENCES cohorts(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  scopes       TEXT NOT NULL DEFAULT 'content',
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at   INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX api_tokens_user ON api_tokens(user_id, created_at DESC);

CREATE TABLE mcp_oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE mcp_oauth_codes (
  code_hash     TEXT PRIMARY KEY,
  client_id     TEXT NOT NULL,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id     TEXT REFERENCES cohorts(id) ON DELETE CASCADE,
  scope         TEXT NOT NULL DEFAULT 'content_admin',
  redirect_uri  TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE INDEX mcp_oauth_codes_expiry ON mcp_oauth_codes(expires_at);

-- ── Support ──────────────────────────────────────────────────────────────
--
-- A thread belongs to the cohort the person was reading when they wrote it, so
-- the admin queue can be filtered per batch. `user_id` is nullable because a
-- guest can open a ticket, and a guest has no account.
CREATE TABLE support_threads (
  id                TEXT PRIMARY KEY,
  user_id           TEXT REFERENCES users(id) ON DELETE SET NULL,
  cohort_id         TEXT REFERENCES cohorts(id) ON DELETE SET NULL,
  access_token_hash TEXT,
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open', 'pending', 'resolved', 'closed')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX support_threads_owner_updated ON support_threads(user_id, updated_at DESC);
CREATE INDEX support_threads_cohort ON support_threads(cohort_id, status, updated_at DESC);
CREATE UNIQUE INDEX support_threads_token
  ON support_threads(access_token_hash) WHERE access_token_hash IS NOT NULL;

CREATE TABLE support_messages (
  id         TEXT PRIMARY KEY,
  thread_id  TEXT NOT NULL REFERENCES support_threads(id) ON DELETE CASCADE,
  author     TEXT NOT NULL CHECK (author IN ('user', 'admin')),
  author_id  TEXT,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX support_messages_thread ON support_messages(thread_id, created_at);

-- ── Instance plumbing ────────────────────────────────────────────────────

CREATE TABLE webhooks (
  id         TEXT PRIMARY KEY,
  url        TEXT NOT NULL,
  events     TEXT NOT NULL,
  secret     TEXT,
  enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX webhooks_events ON webhooks(events);

CREATE TABLE instance_meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE instance_upgrades (
  id           TEXT PRIMARY KEY,
  from_version TEXT,
  to_version   TEXT NOT NULL,
  recorded_at  INTEGER NOT NULL,
  actor        TEXT,
  status       TEXT NOT NULL,
  detail       TEXT
);
CREATE INDEX instance_upgrades_recorded ON instance_upgrades(recorded_at DESC);

CREATE TABLE account_deletion_intents (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  state      TEXT NOT NULL,
  detail     TEXT,
  requested_at INTEGER NOT NULL,
  completed_at INTEGER,
  outcome    TEXT
);
CREATE INDEX account_deletion_intents_pending ON account_deletion_intents(state, requested_at);

CREATE TABLE email_log (
  id         TEXT PRIMARY KEY,
  to_address TEXT NOT NULL,
  template   TEXT NOT NULL,
  status     TEXT NOT NULL,
  error      TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX email_log_created ON email_log(created_at DESC);

-- Per-day write-cap counters. Cohort is part of the name, not a column: the
-- counters are bumped in the same batch as the rows they guard, and a counter
-- named `content:write:2027` needs no join to be read.
CREATE TABLE daily_counters (
  name TEXT NOT NULL,
  day  TEXT NOT NULL,
  n    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (name, day)
);

-- ── Analytics ────────────────────────────────────────────────────────────
--
-- `cohort_id` is nullable because an event can arrive before an identity is
-- resolved (a landing page view). Everything the admin reads per cohort
-- filters on it; an event with NULL counts only in the instance totals.
CREATE TABLE analytics_events (
  id          TEXT PRIMARY KEY,
  cohort_id   TEXT REFERENCES cohorts(id) ON DELETE SET NULL,
  -- Nullable and without a foreign key on purpose: an event can arrive before
  -- an identity is resolved, and a dropped semester must not fail a write that
  -- is only a counter.
  semester_id TEXT,
  session_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('page_view', 'web_vital', 'js_error', 'api_call', 'route_change')),
  path       TEXT,
  metric_name TEXT,
  value      REAL,
  detail     TEXT,
  browser    TEXT,
  device     TEXT,
  connection TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX analytics_events_type_time ON analytics_events(event_type, created_at DESC);
CREATE INDEX analytics_events_time ON analytics_events(created_at DESC);
CREATE INDEX analytics_events_cohort_time ON analytics_events(cohort_id, created_at DESC);
-- No session/path indexes: D1 bills index maintenance as rows written on
-- the highest-insert table, and no query filters by either alone
-- (session_id is only COUNT(DISTINCT)-ed over a time window). See
-- migrations/0047, which dropped them from the legacy chain.

CREATE TABLE analytics_presence (
  id         TEXT PRIMARY KEY,
  cohort_id  TEXT REFERENCES cohorts(id) ON DELETE SET NULL,
  last_seen_at INTEGER NOT NULL,
  detail     TEXT
);
CREATE INDEX analytics_presence_last_seen ON analytics_presence(last_seen_at DESC);

-- NOT NULL, with `shared` meaning the instance total: this table's primary
-- key includes the cohort, and SQLite lets a NULL sit in a primary key (only
-- INTEGER PRIMARY KEY is implicitly NOT NULL), so a nullable column here would
-- allow duplicate "instance" rows instead of one.
CREATE TABLE analytics_day_stats (
  day        TEXT NOT NULL,
  cohort_id  TEXT NOT NULL REFERENCES cohorts(id) ON DELETE CASCADE,
  metric     TEXT NOT NULL,
  value      REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (day, cohort_id, metric)
);
CREATE INDEX analytics_day_stats_metric ON analytics_day_stats(metric, day DESC);

-- AI assistant conversations and proposals: per user, and the cohort is
-- recorded so an admin's per-cohort AI usage view is a plain GROUP BY.
CREATE TABLE ai_assistant_conversations (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id  TEXT REFERENCES cohorts(id) ON DELETE SET NULL,
  title      TEXT,
  messages   TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ai_assistant_conversations_updated ON ai_assistant_conversations(user_id, updated_at DESC);

CREATE TABLE ai_assistant_proposals (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id  TEXT REFERENCES cohorts(id) ON DELETE SET NULL,
  kind       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending'
             CHECK (status IN ('pending', 'applied', 'rejected', 'expired')),
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX ai_assistant_proposals_expiry ON ai_assistant_proposals(expires_at);
