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
--   2. The three secondary indexes that no query actually needed are
--      dropped. Every panel reads by a time window, most filtered by
--      event type first; metric_name and path filters run inside small
--      typed windows, and session_id is only ever COUNT(DISTINCT)-ed over
--      a bounded window, which the created_at index serves. Post-audit an
--      event insert bills ~4 rows written (table + PK + 2 indexes).
--
-- Twin of the same file in the sibling migrations/ and migrations-telemetry/
-- folders (keep the pair byte-identical). The SHARD_SCHEMA_SQL bootstrap in
-- src/index.ts mirrors both halves; its migrations array re-runs the DROPs
-- per isolate bootstrap so a rebuilt table never resurrects them.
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

DROP INDEX IF EXISTS analytics_events_type_metric_time;
DROP INDEX IF EXISTS analytics_events_session;
DROP INDEX IF EXISTS analytics_events_path;
