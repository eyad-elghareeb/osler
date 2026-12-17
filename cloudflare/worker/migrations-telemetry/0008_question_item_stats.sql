-- 0008_question_item_stats.sql — per-item question quality from finished
-- study sessions.
--
-- WHAT
-- One row per (pack, item) holding everything needed to judge whether a
-- QUESTION works: attempts, correct/wrong/skipped, timing sums, flag and
-- reveal counts, plus two bounded JSON matrices.
--
--   options_json  option index → score decile → how many attempts picked it.
--                 The deciles give point-biserial discrimination and the
--                 upper-band distractor rule from ONE fixed-size row; the
--                 alternative (a row per attempt per item) is unbounded.
--   time_json     one counter per timing bucket (see QQ_TIME_EDGES_MS), which
--                 yields an approximate p50/p90 without an event stream.
--
-- WHY WITHOUT ROWID
-- D1 bills index maintenance as rows written. A composite primary key on a
-- WITHOUT ROWID table is the only index the panel's queries need (they always
-- filter by pack), so a counter update costs ONE billed write instead of the
-- ~4 a rowid table with two secondary indexes carries. A 40-question session
-- therefore costs ~40 writes, not ~160.
--
-- question_item_sources is the idempotency ledger: one row per (user, session)
-- already counted. Every counter upsert carries `WHERE NOT EXISTS (...)` on it,
-- so a client re-pushing a session it never saw acknowledged cannot
-- double-count — the same guard question_choice_stats uses. It is pruned on a
-- 180-day window by the hourly maintenance sweep (the aggregates it protects
-- are permanent).
--
-- analytics_job_state is the generic cursor for bounded background jobs; the
-- question-quality backfill stores its page cursor there.
--
-- Volume: rows are one per answered item per pack, so a 500-question library
-- with real usage is a few thousand narrow rows. Writes are proportional to
-- actual study sessions and capped by plan limits (see plan-limits.ts).
--
-- Created by `npm run db:migrate:shards` on the telemetry shard; the worker
-- also self-bootstraps it (SHARD_SCHEMA_SQL in src/index.ts).

CREATE TABLE IF NOT EXISTS question_item_stats (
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
  PRIMARY KEY (pack_uid, item_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS question_item_sources (
  user_id    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  pack_uid   TEXT NOT NULL DEFAULT '',
  items      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, session_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS question_item_sources_created ON question_item_sources(created_at);

CREATE TABLE IF NOT EXISTS analytics_job_state (
  name       TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
