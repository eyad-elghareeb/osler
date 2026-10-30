-- 0005_analytics_presence.sql - compact presence table + index-cost purge.
--
-- D1 bills INDEX MAINTENANCE as "rows written", and analytics_events is the
-- highest-insert table on the instance: the 2026-10-30 quota audit measured
-- the events INSERT billing ~6.4 rows written per stored row (table + PK +
-- 5 secondary indexes), which is 95% of the account's free-tier write
-- budget. Two changes:
--
--   1. Presence pings stop becoming analytics_events rows at all. `ping`
--      now upserts one row into analytics_presence (a session id + a
--      timestamp, WITHOUT ROWID + text PK = 1 billed write per heartbeat,
--      no index upkeep, cron-pruned once it is a day old). The admin live
--      tickers read this table instead of scanning raw events.
--
--   2. The three secondary indexes that no query actually needed are NOT dropped
--      here. Cloudflare documents DDL as "may contribute a mix of read rows and
--      write rows" without saying how many, and a migration that ran on
--      deploy against a 200K-row table could spend an unknown slice of the
--      account's 100K/day write budget (a hard-failing limit). They ship as
--      `npm run drop:analytics-indexes`, which drops them one statement at a
--      time and prints D1's reported rows_written after each, so the cost is
--      measured rather than guessed. Run it once, on a fresh UTC day, after the
--      table has shrunk (retention keeps it at 30 days). Until then an event
--      insert still bills ~6.4 rows written instead of ~4.
--
-- Twin of the same file in the sibling migrations/ folder (keep the pair
-- byte-identical). The SHARD_SCHEMA_SQL bootstrap in src/index.ts mirrors both
-- halves; it creates these tables and deliberately does not run the DROPs.
--
-- Note on the ping CHECK constraint: analytics_events' CHECK list still
-- includes 'ping' (older workers persist it), but new ingest never writes
-- a ping row there. The CHECK is kept so a stale row batch from an old
-- deployment cannot fail mid-flight.

CREATE TABLE IF NOT EXISTS analytics_presence (
  session_id TEXT PRIMARY KEY,
  last_seen  INTEGER NOT NULL
) WITHOUT ROWID;

-- Per-day distinct-tab counts, finalized by the hourly cron next to
-- analytics_daily. Lets the admin overview total a session range over ~30
-- rollup rows instead of a COUNT(DISTINCT session_id) scan of every raw
-- event in range. Days predating this table stay at 0.
CREATE TABLE IF NOT EXISTS analytics_day_stats (
  day      TEXT NOT NULL PRIMARY KEY,
  sessions INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- The three unserved analytics_events indexes are NOT dropped here: DDL write
-- cost is undocumented ("may contribute a mix of read and write rows") and this
-- migration can run against a 200K-row table on an instance whose telemetry
-- lives in the core database. Use `npm run drop:analytics-indexes` instead — it
-- drops them one statement at a time and prints D1's reported rows_written.
-- See migrations-telemetry/0005 for the full rationale.
