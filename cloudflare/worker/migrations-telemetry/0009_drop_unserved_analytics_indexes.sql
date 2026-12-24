-- 0009_drop_unserved_analytics_indexes.sql — telemetry twin of
-- migrations/0047 (see there for the full rationale).
--
-- The three DROP INDEX statements are metadata-only and stay cheap on a
-- populated analytics_events. They take an event insert from ~6 billed
-- rows written (table + PK + 5 secondary indexes) to ~3; the two served
-- indexes (type_time, time) are what every panel query uses, and the
-- runtime bootstrap in src/d1.ts already creates only those two.
DROP INDEX IF EXISTS analytics_events_session;
DROP INDEX IF EXISTS analytics_events_path;
DROP INDEX IF EXISTS analytics_events_type_metric_time;

-- The one index this migration adds: analytics_presence.last_seen, for
-- the "visitors now" poll (COUNT WHERE last_seen >= now-5min). Presence
-- is cron-pruned to 24h (one row per tab-session per day), so building
-- the index scans a few hundred rows, not the events table. Without it
-- every poll scanned the whole presence table (~12.9K rows read/hour
-- for a dashboard left open at the old 60s cadence; the client now
-- polls every 5 minutes). The runtime bootstrap creates the same index
-- for unsharded instances, whose presence table lives in core and never
-- sees this migration chain.
CREATE INDEX IF NOT EXISTS analytics_presence_last_seen
  ON analytics_presence(last_seen DESC);
