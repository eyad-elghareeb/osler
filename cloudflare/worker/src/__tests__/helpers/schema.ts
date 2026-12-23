/**
 * Load the real baseline schema into a test database.
 *
 * The migration files are the schema; a test that hand-writes its own DDL can
 * drift from them and still pass. This reads the seven files at build time
 * (`?raw`) and applies them, so a constraint or trigger that changes in the
 * migration changes in the test too.
 *
 * The splitter is not a `split(";")`: a `CREATE TRIGGER` body holds semicolons
 * between BEGIN and END, and a naive split drops every trigger — half of what
 * the schema enforces — while leaving a green suite behind.
 */

const migrationFiles = import.meta.glob("../../../migrations-fresh/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

export function migrationStatements(): string[] {
  const sql = Object.keys(migrationFiles)
    .sort()
    .map((name) => migrationFiles[name])
    .join("\n");
  const out: string[] = [];
  let buffer = "";
  let inTrigger = false;
  for (const line of sql.split("\n")) {
    const trimmed = line.trim();
    buffer += `${line}\n`;
    if (!trimmed || trimmed.startsWith("--")) continue;
    if (/^CREATE\s+TRIGGER/i.test(trimmed)) inTrigger = true;
    if (inTrigger) {
      if (/^END\s*;?$/i.test(trimmed)) {
        inTrigger = false;
        out.push(buffer.trim());
        buffer = "";
      }
      continue;
    }
    if (trimmed.endsWith(";")) {
      out.push(buffer.trim());
      buffer = "";
    }
  }
  if (buffer.trim()) out.push(buffer.trim());
  return out.filter((s) => s && !s.split("\n").every((line) => !line.trim() || line.trim().startsWith("--")));
}

export async function applyBaselineSchema(db: D1Database): Promise<void> {
  for (const statement of migrationStatements()) {
    await db.prepare(statement).run();
  }
}

/** The rows every cohort-scoped table's foreign keys need. */
export async function seedScope(db: D1Database, opts: { cohort?: string; semesters?: string[]; user?: string } = {}): Promise<void> {
  const cohort = opts.cohort ?? "b1";
  const semesters = opts.semesters ?? ["sem-7", "sem-8"];
  const user = opts.user ?? "u1";
  const at = 1_000;
  await db.prepare("INSERT INTO cohorts (id, label, kind, created_at, updated_at) VALUES (?, ?, 'batch', ?, ?)")
    .bind(cohort, `Batch ${cohort}`, at, at).run();
  for (const semester of semesters) {
    await db.prepare("INSERT INTO semesters (id, cohort_id, slug, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(semester, cohort, semester, `Semester ${semester}`, at, at).run();
  }
  await db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at, updated_at)
     VALUES (?, ?, 'Student', 'hash', 'salt', ?, ?)`,
  ).bind(user, user, at, at).run();
}

/* ───────────── bringing a hand-written fixture up to the cohort schema ───── */

/**
 * The tables the request seam reads, and nothing else.
 *
 * `instance_settings` is deliberately absent: a fixture that has no policy row
 * keeps using the worker plan, which is what these tests configure through
 * `__setWorkerPlanForTests`. Creating an empty table would silently switch the
 * policy to `normalizeAccessPolicy(undefined)` and change what every cell means.
 */
const SCOPE_TABLES = new Set(["cohorts", "semesters", "user_cohorts", "staff_grants", "user_semesters"]);

function createdTableName(statement: string): string | null {
  // Not anchored: the splitter keeps the comment block that introduces a table,
  // so a statement starts with `--` lines and the CREATE is a few lines down.
  const match = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([a-z_][a-z0-9_]*)["`]?/i.exec(statement);
  return match ? match[1].toLowerCase() : null;
}

async function hasColumn(db: D1Database, table: string, column: string): Promise<boolean> {
  const result = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return (result.results ?? []).some((row) => row.name === column);
}

async function hasTable(db: D1Database, table: string): Promise<boolean> {
  const row = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").bind(table).first<{ name: string }>();
  return !!row;
}

async function addColumnIfMissing(db: D1Database, table: string, column: string, type: string): Promise<void> {
  // A fixture may not write every table the seam can read (the instance-token
  // fixture has no sessions table at all, because its credential is a token);
  // a missing table is that fixture's shape, not a column to add to nothing.
  if (!(await hasTable(db, table))) return;
  if (await hasColumn(db, table, column)) return;
  await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
}

/**
 * Give a hand-written fixture the tables and columns the scope reads.
 *
 * Most integration tests in this directory predate the cohort chain and write
 * their own `users` and `sessions` DDL. On this branch the schema is
 * cohort-native from birth, so a fixture without `user_cohorts` is describing an
 * instance that cannot exist — and the seam answered every request from it with
 * `no_identity`, which read as "the app does not send a scope" and sent me
 * looking in the wrong place for a day.
 *
 * The DDL is the migration's own, extracted by table name, so a constraint that
 * changes in `migrations-fresh/` changes here too. The triggers are NOT
 * installed: they belong to the whole-table definition, and a fixture that adds
 * them to a `sessions` table it wrote itself would start refusing its own seeds.
 * Tests that want the triggers run `applyBaselineSchema`.
 */
export async function adoptCohortSchema(db: D1Database): Promise<void> {
  for (const statement of migrationStatements()) {
    const name = createdTableName(statement);
    if (!name || !SCOPE_TABLES.has(name)) continue;
    try {
      await db.prepare(statement).run();
    } catch (error) {
      if (!/already exists/i.test(String(error))) throw error;
    }
  }
  await addColumnIfMissing(db, "users", "cohort_id", "TEXT");
  await addColumnIfMissing(db, "users", "semester_id", "TEXT");
  await addColumnIfMissing(db, "sessions", "active_cohort_id", "TEXT");
}

/**
 * The rows the new foreign keys need, derived from what the fixture already says.
 *
 * Every `users.cohort_id` becomes a real batch row, every user a live membership
 * in it, and every session the batch its user is in. `shared` is seeded because
 * the migration seeds it and a global staff member's resolution can land there.
 *
 * The membership role is always `student`: this helper is not the place to
 * translate the legacy `users.role` column into grants, because those roles are
 * still read by the routes through `user_scopes` and translating them here would
 * grant powers twice, by two different mechanisms, and only one of them would be
 * under test.
 */
export async function backfillCohortScope(db: D1Database, opts: { at?: number } = {}): Promise<void> {
  const at = opts.at ?? 1_000;
  await db
    .prepare("INSERT OR IGNORE INTO cohorts (id, label, kind, status, listed, guest_open, sort_order, created_at, updated_at) VALUES ('shared', 'All cohorts', 'instance', 'active', 0, 0, 0, ?, ?)")
    .bind(at, at)
    .run();
  await db
    .prepare("INSERT OR IGNORE INTO cohorts (id, label, kind, created_at, updated_at) SELECT DISTINCT cohort_id, cohort_id, 'batch', ?, ? FROM users WHERE cohort_id IS NOT NULL AND cohort_id <> ''")
    .bind(at, at)
    .run();
  await db
    .prepare("INSERT OR IGNORE INTO user_cohorts (user_id, cohort_id, role, is_primary, joined_at) SELECT id, cohort_id, 'student', 1, ? FROM users WHERE cohort_id IS NOT NULL AND cohort_id <> ''")
    .bind(at)
    .run();
  if ((await hasTable(db, "sessions")) && (await hasColumn(db, "sessions", "active_cohort_id"))) {
    await db
      .prepare("UPDATE sessions SET active_cohort_id = (SELECT cohort_id FROM users WHERE users.id = sessions.user_id) WHERE active_cohort_id IS NULL")
      .run();
  }
}
