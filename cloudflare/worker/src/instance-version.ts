// The version an instance is on, and the record of how it got there.
//
// Two different numbers matter and they are not the same thing:
//   • the recorded version, which is the release tag the deploy was made from.
//     Only the thing that deployed knows it, so it is written here at deploy
//     time (the Instance Generator, or a person running the deploy).
//   • the schema version, which is the last migration wrangler applied. That is
//     already recorded, in wrangler's own `d1_migrations` table, so it is read
//     from there instead of being kept a second time and drifting.
//
// A third, `codeVersion`, is the version the running bundle was built from. It
// comes from a deploy-time variable, and when it disagrees with the recorded
// version the instance is running code nobody recorded — which is exactly the
// state an upgrade has to be able to see.

export const INSTANCE_VERSION_KEY = "app_version";

/** Release tags, semver and git shas all pass; prose and control characters do not. */
export function isVersionString(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(value);
}

export interface UpgradeRow {
  id: string;
  fromVersion: string | null;
  toVersion: string;
  recordedAt: number;
  actor: string | null;
  status: string;
  detail: string | null;
}

export interface RecordedVersion {
  version: string;
  recordedAt: number;
}

/** Per-isolate cache (see ensureAssistantTable): two CREATE TABLE
 *  statements per call, for tables that already exist, is a standing
 *  D1 tax on every version read/write. Failures are evicted; tests
 *  that drop the tables call resetInstanceSchemaCache(). */
let instanceSchemaReady = new WeakMap<D1Database, Promise<void>>();
export function resetInstanceSchemaCache(): void {
  instanceSchemaReady = new WeakMap();
}
export function ensureInstanceTables(db: D1Database): Promise<void> {
  const cached = instanceSchemaReady.get(db);
  if (cached) return cached;
  const run = db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS instance_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS instance_upgrades (id TEXT PRIMARY KEY, from_version TEXT, to_version TEXT NOT NULL, recorded_at INTEGER NOT NULL, actor TEXT, status TEXT NOT NULL, detail TEXT)",
    ),
  ]).then(() => undefined);
  instanceSchemaReady.set(db, run);
  run.catch(() => { instanceSchemaReady.delete(db); });
  return run;
}

export async function readRecordedVersion(db: D1Database): Promise<RecordedVersion | null> {
  const row = await db
    .prepare("SELECT value, updated_at FROM instance_meta WHERE key = ?")
    .bind(INSTANCE_VERSION_KEY)
    .first<{ value: string; updated_at: number }>();
  if (!row) return null;
  return { version: String(row.value), recordedAt: Number(row.updated_at) };
}

/** The last migration wrangler applied, or null when the table is not there
 *  yet. A database that has never been migrated is not an error: it is a fact
 *  the caller should see rather than a 500. */
export async function readSchemaVersion(db: D1Database): Promise<{ last: string | null; count: number }> {
  try {
    // One statement: the last migration and how many there are are two
    // scalar answers about the same table, not two round trips.
    const row = await db
      .prepare(
        "SELECT (SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1) AS last, (SELECT COUNT(*) FROM d1_migrations) AS n",
      )
      .first<{ last: string | null; n: number }>();
    return { last: row?.last ? String(row.last) : null, count: Number(row?.n ?? 0) };
  } catch {
    return { last: null, count: 0 };
  }
}

export async function readUpgrades(db: D1Database, limit = 10): Promise<UpgradeRow[]> {
  const bounded = Math.min(50, Math.max(1, Math.floor(limit)));
  const { results } = await db
    .prepare(
      "SELECT id, from_version, to_version, recorded_at, actor, status, detail FROM instance_upgrades ORDER BY recorded_at DESC LIMIT ?",
    )
    .bind(bounded)
    .all<{ id: string; from_version: string | null; to_version: string; recorded_at: number; actor: string | null; status: string; detail: string | null }>();
  return (results ?? []).map((row) => ({
    id: String(row.id),
    fromVersion: row.from_version ?? null,
    toVersion: String(row.to_version),
    recordedAt: Number(row.recorded_at),
    actor: row.actor ?? null,
    status: String(row.status),
    detail: row.detail ?? null,
  }));
}

export interface InstanceVersionSnapshot {
  recorded: RecordedVersion | null;
  schema: { last: string | null; count: number };
  upgrades: UpgradeRow[];
}

/**
 * The version screen's three reads in one statement: the recorded
 * version, the schema version and the recent upgrades were three
 * parallel statements on every admin version read. The meta and
 * schema answers ride as tagged rows beside the upgrade rows, in the
 * order the separate reads answered. A half-migrated database keeps
 * the per-table answers through the fallback — a missing
 * `d1_migrations` still reads as no schema beside a recorded version
 * and its history, exactly as the three reads behaved.
 */
export async function readInstanceVersionSnapshot(
  db: D1Database,
  limit = 10,
): Promise<InstanceVersionSnapshot> {
  const bounded = Math.min(50, Math.max(1, Math.floor(limit)));
  try {
    const { results } = await db
      .prepare(
        `SELECT 0 AS ord, 'meta' AS kind, value AS a, updated_at AS b,
                NULL AS c, NULL AS d, NULL AS e, NULL AS f, NULL AS g
           FROM instance_meta WHERE key = ?
         UNION ALL
         SELECT 1, 'schema',
                (SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1),
                (SELECT COUNT(*) FROM d1_migrations),
                NULL, NULL, NULL, NULL, NULL
         UNION ALL
         SELECT 2, 'upgrade', id, recorded_at, from_version, to_version, actor, status, detail
           FROM (SELECT id, from_version, to_version, recorded_at, actor, status, detail
                   FROM instance_upgrades ORDER BY recorded_at DESC LIMIT ?)
         ORDER BY ord, b DESC`,
      )
      .bind(INSTANCE_VERSION_KEY, bounded)
      .all<{
        kind: string;
        a: string | null;
        b: number | null;
        c: string | null;
        d: string | null;
        e: string | null;
        f: string | null;
        g: string | null;
      }>();
    let recorded: RecordedVersion | null = null;
    let schema: InstanceVersionSnapshot["schema"] = { last: null, count: 0 };
    const upgrades: UpgradeRow[] = [];
    for (const row of results ?? []) {
      if (row.kind === "meta" && row.a !== null) {
        recorded = { version: String(row.a), recordedAt: Number(row.b) };
      } else if (row.kind === "schema") {
        schema = { last: row.a ? String(row.a) : null, count: Number(row.b ?? 0) };
      } else if (row.kind === "upgrade") {
        upgrades.push({
          id: String(row.a),
          fromVersion: row.c ?? null,
          toVersion: String(row.d),
          recordedAt: Number(row.b),
          actor: row.e ?? null,
          status: String(row.f),
          detail: row.g ?? null,
        });
      }
    }
    return { recorded, schema, upgrades };
  } catch {
    const [recorded, schema, upgrades] = await Promise.all([
      readRecordedVersion(db).catch(() => null),
      readSchemaVersion(db),
      readUpgrades(db, bounded).catch(() => [] as UpgradeRow[]),
    ]);
    return { recorded, schema, upgrades };
  }
}

export interface RecordResult {
  ok: boolean;
  changed: boolean;
  version: string;
  previous: string | null;
}

/**
 * Record the version this instance is running.
 *
 * Idempotent: recording the same version twice writes the row and appends
 * nothing, so a redeploy of the same tag does not fill the history with noise.
 * A change appends one row, which is the only place an upgrade is recorded as
 * having happened.
 */
export async function recordVersion(
  db: D1Database,
  input: { version: string; actor?: string | null; note?: string | null; now: number; id: string },
): Promise<RecordResult> {
  await ensureInstanceTables(db);
  const current = await readRecordedVersion(db);
  const previous = current?.version ?? null;
  await db
    .prepare(
      "INSERT INTO instance_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(INSTANCE_VERSION_KEY, input.version, input.now)
    .run();
  if (previous === input.version) {
    return { ok: true, changed: false, version: input.version, previous };
  }
  await db
    .prepare(
      "INSERT INTO instance_upgrades (id, from_version, to_version, recorded_at, actor, status, detail) VALUES (?, ?, ?, ?, ?, 'ok', ?)",
    )
    .bind(input.id, previous, input.version, input.now, input.actor ?? null, input.note ?? null)
    .run();
  return { ok: true, changed: true, version: input.version, previous };
}
