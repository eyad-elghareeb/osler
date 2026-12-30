// ---------------------------------------------------------------------------
// D1 shard routing and schema bootstrap.
//
// One deployment may bind up to nine D1 databases: core, exams, six sync
// shards and telemetry. A user's progress lives on exactly one sync shard for
// life (`users.sync_shard`), and telemetry lives on its own database when one
// is bound. Absent bindings collapse to core, which is the single-database
// shape every instance had before sharding existed.
//
// The bootstrap below exists because a shard binding pointed at a database
// without its schema (bindings added before migrations ran, a recreated
// database, a restored backup, plain local dev) would turn every sync query
// into a 500. The statements are byte-identical to migrations-sync/ and
// migrations-telemetry/, so the two can never disagree about the shape.
// ---------------------------------------------------------------------------

import type { Env } from "./env";



/** Number of sync shard databases in the pool. */
export const SYNC_SHARD_COUNT = 6;
/** The sync shard bindings actually present in this deployment. */
export function boundSyncDbs(env: Env): D1Database[] {
  return [env.DB_SYNC_1, env.DB_SYNC_2, env.DB_SYNC_3, env.DB_SYNC_4, env.DB_SYNC_5, env.DB_SYNC_6]
    .filter((db): db is D1Database => !!db);
}
/** Every sync shard a whole-pool scan must cover (single DB when unsharded). */
export function allSyncDbs(env: Env): D1Database[] {
  const bound = boundSyncDbs(env);
  return bound.length ? bound : [env.DB];
}
/** The sync shard database that owns `shard`'s users. Out-of-range or
 *  partial bindings fold into the bound pool rather than failing. */
export function syncDb(env: Env, shard: number): D1Database {
  const bound = boundSyncDbs(env);
  if (bound.length === 0) return env.DB;
  const n = Number.isInteger(shard) && shard >= 1 ? shard : 1;
  return bound[(n - 1) % bound.length];
}
/** The shard number recorded on a user row, normalized for pre-backfill
 *  rows (sync_shard is NULL until `npm run db:shard` assigns it). */
export function userSyncShard(user: { sync_shard?: number | null }): number {
  const n = Number(user?.sync_shard);
  return Number.isInteger(n) && n >= 1 && n <= SYNC_SHARD_COUNT ? n : 1;
}
/** Deterministic user→shard assignment (djb2 over the user id). MUST stay
 *  in sync with the copy in scripts/shard-d1.mjs — both decide where a
 *  user's rows live. */
export function syncShardForUserId(id: string): number {
  let h = 5381;
  for (let i = 0; i < id.length; i++) h = ((h * 33) ^ id.charCodeAt(i)) >>> 0;
  return (h % SYNC_SHARD_COUNT) + 1;
}
/** Telemetry shard: analytics_events, question_choice_* + their daily
 *  write-cap counters (counters are bumped in the same batch as the
 *  telemetry rows they guard, so they must share its database). */
export function telemetryDb(env: Env): D1Database {
  return env.DB_TELEMETRY ?? env.DB;
}
/** Free-tier storage ceiling per D1 database. */
export const D1_FREE_TIER_DB_BYTES = 500 * 1024 * 1024;
/** Number of D1 databases this deployment binds (1 unsharded, up to 9
 *  fully sharded: core + exams + 6 sync + telemetry). Only the STORAGE
 *  quota scales with this. */
export function d1ShardCount(env: Env): number {
  return 1 + (env.EXAMS_DB ? 1 : 0) + boundSyncDbs(env).length + (env.DB_TELEMETRY ? 1 : 0);
}
export const SHARD_SCHEMA_SQL: Record<"sync" | "telemetry", string[]> = {
  sync: [
    `CREATE TABLE IF NOT EXISTS progress_documents (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  compressed INTEGER NOT NULL DEFAULT 0,
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
)`,
    `CREATE TABLE IF NOT EXISTS sync_document_snapshots (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
) WITHOUT ROWID`,
  ],
  telemetry: [
    `CREATE TABLE IF NOT EXISTS analytics_events (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL,
  event_type   TEXT NOT NULL CHECK (event_type IN (
    'page_view', 'web_vital', 'js_error', 'api_call', 'route_change', 'ping'
  )),
  path         TEXT,
  metric_name  TEXT,
  value        REAL,
  detail       TEXT,
  browser      TEXT,
  device       TEXT,
  connection   TEXT,
  created_at   INTEGER NOT NULL
)`,
    // D1 bills INDEX MAINTENANCE as rows written, so every secondary index on
    // the highest-insert table costs ~1 billed row per event forever. The
    // two indexes below are the only ones any query actually uses (every
    // panel filters by a time window, most by event type first). The former
    // session / path / (event_type, metric_name) indexes are no longer
    // created here; migrations 0047 (core) / 0009 (telemetry) drop the ones
    // that still exist on live tables — DROP INDEX is metadata-only in
    // SQLite (no table scan, no per-row rewrite), so the migration stays
    // cheap on a populated database. 2026-10-30 quota audit: those three
    // indexes tripled the
    // account's analytics write bill while no panel needed them (metric_name
    // and path filter inside small typed windows; session_id is only ever
    // COUNT(DISTINCT)-ed over a time window, which the created_at index
    // serves).
    "CREATE INDEX IF NOT EXISTS analytics_events_type_time ON analytics_events(event_type, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS analytics_events_time      ON analytics_events(created_at DESC)",
    // Presence heartbeats live in a compact two-column table instead of
    // becoming analytics_events rows: 1 billed write per ping instead of
    // ~4, a couple hundred live rows for the "visitors now" count. Rows are
    // cron pruned after 24h, so the table never grows past one row per
    // tab-session seen that day. The last_seen index costs one extra billed
    // write per ping upsert, but the "visitors now" poll
    // (COUNT WHERE last_seen >= now-5min) otherwise scans every row pruned
    // only daily (~215 rows x 60 polls/hr left open = ~12.9K rows read/hr);
    // with the index it reads only the live window, and the client now
    // polls every 5 minutes instead of every minute.
    `CREATE TABLE IF NOT EXISTS analytics_presence (
  session_id TEXT PRIMARY KEY,
  last_seen  INTEGER NOT NULL
) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS analytics_presence_last_seen ON analytics_presence(last_seen DESC)",
    `CREATE TABLE IF NOT EXISTS question_choice_stats (
  uid           TEXT NOT NULL,
  qid           TEXT NOT NULL,
  choice        INTEGER NOT NULL,
  options_count INTEGER NOT NULL DEFAULT 0,
  count         INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (uid, qid, choice)
)`,
    "CREATE INDEX IF NOT EXISTS question_choice_stats_updated ON question_choice_stats(updated_at)",
    `CREATE TABLE IF NOT EXISTS question_choice_respondents (
  aid        TEXT NOT NULL,
  uid        TEXT NOT NULL,
  qid        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (aid, uid, qid)
)`,
    "CREATE INDEX IF NOT EXISTS question_choice_respondents_created ON question_choice_respondents(created_at)",
    `CREATE TABLE IF NOT EXISTS daily_counters (
  name TEXT NOT NULL,
  day  TEXT NOT NULL,
  n    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (name, day)
)`,
    // Permanent daily rollup of the raw event stream: the cron finalizes
    // closed UTC days into it (earliest ~01:00 after the day ends - ingest
    // clamps client timestamps to the last hour), and raw events prune after
    // 30 days - the rollup is what keeps all-time aggregate statistics alive
    // after the raw rows are gone.
    `CREATE TABLE IF NOT EXISTS analytics_daily (
  day        TEXT NOT NULL,
  event_type TEXT NOT NULL,
  events     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event_type)
)`,
    // One row per UTC day: the day's COUNT(DISTINCT session_id), finalized by
    // the same cron window as analytics_daily. Lets the admin overview total
    // range sessions over ~30 rollup rows instead of a COUNT(DISTINCT) scan
    // of raw events (previously ~100K rows read per 30d call). Days predating
    // this table stay at 0 - meaningfully-priced ranges start when it did.
    `CREATE TABLE IF NOT EXISTS analytics_day_stats (
  day      TEXT NOT NULL PRIMARY KEY,
  sessions INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID`,
    // Rollup progress marker: every day <= last_day is fully reflected in
    // analytics_daily and is never rescanned by the cron.
    `CREATE TABLE IF NOT EXISTS analytics_rollup_state (
  id       INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  last_day TEXT NOT NULL
)`,
    // Precomputed student-facing choice stats. The 12h cron refreshes each
    // pack's JSON blob from question_choice_stats; students read ONLY this
    // table instead of aggregating raw counters on every request.
    `CREATE TABLE IF NOT EXISTS question_choice_stats_cache (
  uid                TEXT NOT NULL PRIMARY KEY,
  stats              TEXT NOT NULL,
  percentages        TEXT NOT NULL,
  computed_at        INTEGER NOT NULL,
  source_max_updated INTEGER NOT NULL,
  min_sample         INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID`,
    // Per-item question quality, derived from finished study sessions (see
    // migrations-telemetry/0008). WITHOUT ROWID + a composite primary key is
    // the only index the panels need, so a counter update bills ONE row
    // written instead of the ~4 a rowid table with two indexes carries.
    `CREATE TABLE IF NOT EXISTS question_item_stats (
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
) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS question_item_sources (
  user_id    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  pack_uid   TEXT NOT NULL DEFAULT '',
  items      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, session_id)
) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS question_item_sources_created ON question_item_sources(created_at)",
    `CREATE TABLE IF NOT EXISTS analytics_job_state (
  name       TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
) WITHOUT ROWID`,
  ],
};
export const SHARD_SCHEMA_MIGRATIONS: Record<"sync" | "telemetry", string[]> = {
  // Best-effort ALTERs that bring shard tables created by the CREATE block
  // (or by an older worker build) up to the current shape. SQLite has no
  // `ADD COLUMN IF NOT EXISTS`, so these are run OUTSIDE the main batch with
  // failures swallowed - a "duplicate column" error means the migration
  // already applied (migrations remain the source of truth); any other
  // failure surfaces on the real query. Keep byte-identical with
  // migrations-sync/ + migrations/.
  //
  // The DROP INDEX statements for the three unserved analytics_events
  // indexes are deliberately NOT here: they ship once, in migrations
  // 0047/0009, instead of being re-issued by every cold isolate.
  sync: ["ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0"],
  telemetry: [],
};
export const shardSchemaReady: Partial<Record<string, Promise<void>>> = {};

/** Schema objects the bootstrap owns, per shard kind. The cold-isolate
 *  probe reads these names from sqlite_master in ONE query; when every
 *  object already exists (the migrated-instance steady state) the DDL
 *  batch is skipped entirely. Before the probe, a cold isolate serving
 *  one analytics request issued ~35 DDL statements (6 sync shards x
 *  table+table+ALTER, plus the telemetry batch), and the sync ALTER
 *  always failed with "duplicate column" on a migrated database. */
export const SHARD_SCHEMA_OBJECTS: Record<"sync" | "telemetry", string[]> = {
  sync: ["progress_documents", "sync_document_snapshots"],
  telemetry: [
    "analytics_events", "analytics_events_type_time", "analytics_events_time",
    "analytics_presence", "analytics_presence_last_seen",
    "question_choice_stats", "question_choice_stats_updated",
    "question_choice_respondents", "question_choice_respondents_created",
    "daily_counters", "analytics_daily", "analytics_day_stats",
    "analytics_rollup_state", "question_choice_stats_cache",
    "question_item_stats", "question_item_sources",
    "question_item_sources_created", "analytics_job_state",
  ],
};

/** True when every bootstrap object already exists. Sync additionally
 *  requires the record_count column the ALTER would add — read from the
 *  stored CREATE TABLE text, so no PRAGMA (D1 refuses some) is needed.
 *  A probe failure answers false: the DDL batch below is the heal, and a
 *  dead binding still fails loudly there / on the real query. */
async function shardSchemaPresent(db: D1Database, kind: "sync" | "telemetry"): Promise<boolean> {
  const names = SHARD_SCHEMA_OBJECTS[kind];
  try {
    const rows = await db
      .prepare(`SELECT name, sql FROM sqlite_master WHERE name IN (${names.map(() => "?").join(",")})`)
      .bind(...names)
      .all<{ name: string; sql: string | null }>();
    const found = new Map((rows.results ?? []).map((r) => [r.name, r.sql ?? ""]));
    if (!names.every((name) => found.has(name))) return false;
    if (kind === "sync" && !/\brecord_count\b/.test(found.get("progress_documents") ?? "")) return false;
    return true;
  } catch {
    return false;
  }
}

/** Idempotently create the shard's tables if missing (once per isolate).
 *  Sync bootstrap applies per pool shard (`index`); telemetry is a single
 *  database. Cold isolates probe first (one sqlite_master read) and only
 *  run the DDL batch when something is actually missing. Rejects only
 *  when the database itself is unreachable — a missing schema heals
 *  here, a dead binding still fails loudly on the real query. */
export function ensureShardSchema(env: Env, kind: "sync" | "telemetry", index = 1): Promise<void> {
  const key = `${kind}:${index}`;
  const cached = shardSchemaReady[key];
  if (cached) return cached;
  const db = kind === "sync" ? syncDb(env, index) : telemetryDb(env);
  const run = (async () => {
    if (await shardSchemaPresent(db, kind)) return;
    await db.batch(SHARD_SCHEMA_SQL[kind].map((sql) => db.prepare(sql)));
    // Alters after the CREATEs: in parallel the ALTER can lose the race on
    // a fresh database and its swallowed failure leaves the column missing.
    await Promise.all(SHARD_SCHEMA_MIGRATIONS[kind].map((sql) =>
      db.prepare(sql).run().catch(() => undefined),
    ));
  })().then(() => undefined);
  shardSchemaReady[key] = run;
  // A failed bootstrap is never cached — the next request retries, so a
  // transient D1 blip can't wedge the isolate until recycle.
  run.catch(() => { delete shardSchemaReady[key]; });
  return run;
}

export async function syncDbProgressTotals(env: Env): Promise<{ total: number; raw_bytes: number }> {
  // raw_bytes is maintained on every write (the uncompressed size), so
  // the quota panel sums that integer column instead of SUM(LENGTH(payload)),
  // which forced SQLite to walk every payload page of every progress
  // document just to measure it. The panel's byte figure is an estimate
  // either way; raw_bytes is the conservative (pre-compression) side.
  const rows = await Promise.all(
    allSyncDbs(env).map((db) =>
      db.prepare("SELECT COUNT(*) AS total, SUM(raw_bytes) AS raw_bytes FROM progress_documents")
        .first<{ total: number; raw_bytes: number | null }>()
        .catch(() => null),
    ),
  );
  return rows.reduce<{ total: number; raw_bytes: number }>(
    (acc, r) => ({
      total: acc.total + (Number(r?.total) || 0),
      raw_bytes: acc.raw_bytes + (Number(r?.raw_bytes) || 0),
    }),
    { total: 0, raw_bytes: 0 },
  );
}
