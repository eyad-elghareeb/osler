/**
 * Does the exams database match the migrations that define it?
 *
 * The exams database has two implementations of one schema: the numbered
 * migrations in `migrations-exams/` (the canonical one) and `ensureExamSchema`
 * in exams.ts, which creates the same tables in code on first use. The two
 * agree only while somebody keeps mirroring them, and nothing checked that
 * anybody did.
 *
 * This compares the live shape against the migrations and reports the
 * divergence with the migration that supplies what is missing. It reports; it
 * never throws and never blocks serving. A live instance whose exams database
 * is behind must not start failing requests because a diagnostic noticed - it
 * has to keep working, with the divergence loud in the log and visible on the
 * admin health page until an operator runs `npm run db:migrate:exams`.
 *
 * What it cannot check: migration 0004 is a data backfill (`UPDATE exams SET
 * cohort_id = 'default'`), not a shape. A database can match every table and
 * column here and still be missing that update, so this check is a floor and
 * not a substitute for running the migrations.
 */
import { EXPECTED_EXAM_COLUMNS, EXPECTED_EXAM_TABLES } from "./exams-schema.expected";

export interface ExamsSchemaDivergence {
  kind: "table" | "column";
  table: string;
  column?: string;
  /** The migration that supplies it. */
  migration: string;
}

export interface ExamsSchemaReport {
  /** Every expected table and column is present. */
  ok: boolean;
  /** False when there is no exams database bound at all (exam mode off). */
  checked: boolean;
  divergences: ExamsSchemaDivergence[];
  /** The check itself failed; `ok` is then false and `divergences` is empty. */
  error?: string;
}

/**
 * Column names a CREATE TABLE statement declares.
 *
 * Read from the stored statement rather than from `PRAGMA table_info`, because
 * the pragma is not authorized on every surface this runs on: wrangler's local
 * D1 refuses it with SQLITE_AUTH, so a check built on it would report its own
 * failure instead of the database's shape. `sqlite_master` answers everywhere.
 *
 * The stored text is what SQLite kept, and it is not tidy: a column added by
 * ALTER TABLE is appended on the line of the last one (`updated_at INTEGER,
 * folder_id TEXT`), so columns are split at top-level commas and not at lines.
 */
export function columnsInCreateTable(sql: string): Set<string> {
  // Comments first: a comment can contain a comma, and a comma inside a
  // comment would otherwise split a column definition in two.
  const text = sql.replace(/--[^\n]*/g, "");
  const open = text.indexOf("(");
  if (open === -1) return new Set();
  let depth = 0;
  let end = text.length;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) {
      end = i;
      break;
    }
  }
  const body = text.slice(open + 1, end);
  const parts: string[] = [];
  let current = "";
  let nested = 0;
  for (const ch of body) {
    if (ch === "(") nested++;
    if (ch === ")") nested--;
    if (ch === "," && nested === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);

  const constraint = /^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT|KEY)\b/i;
  const columns = new Set<string>();
  for (const part of parts) {
    const line = part.trim();
    if (!line || constraint.test(line)) continue;
    const name = /^["'`[]?([A-Za-z_][A-Za-z0-9_]*)["'`\]]?\s/.exec(line);
    if (name) columns.add(name[1]);
  }
  return columns;
}

/** Never throws. A failing probe reports itself rather than the request. */
export async function checkExamsSchema(db: D1Database | undefined | null): Promise<ExamsSchemaReport> {
  if (!db) return { ok: true, checked: false, divergences: [] };
  try {
    // One query: the tables and their statements, which carry the columns.
    const rows = await db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
      .all<{ name: string; sql: string | null }>();
    const columnsByTable = new Map<string, Set<string>>();
    for (const row of rows.results ?? []) {
      if (typeof row?.name === "string" && typeof row?.sql === "string") columnsByTable.set(row.name, columnsInCreateTable(row.sql));
    }

    const divergences: ExamsSchemaDivergence[] = [];
    for (const { table, migration } of EXPECTED_EXAM_TABLES) {
      if (!columnsByTable.has(table)) divergences.push({ kind: "table", table, migration });
    }
    for (const { table, column, migration } of EXPECTED_EXAM_COLUMNS) {
      const columns = columnsByTable.get(table);
      if (!columns) continue; // the table itself is the finding
      if (!columns.has(column)) divergences.push({ kind: "column", table, column, migration });
    }

    return { ok: divergences.length === 0, checked: true, divergences };
  } catch (error) {
    return { ok: false, checked: true, divergences: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/** One line an operator can act on, or null when there is nothing to say. */
export function describeExamsSchema(report: ExamsSchemaReport): string | null {
  if (!report.checked) return null;
  if (report.error) return `exams schema check failed: ${report.error}`;
  if (report.ok) return null;
  const parts = report.divergences.slice(0, 6).map((d) =>
    d.kind === "table" ? `missing table ${d.table} (${d.migration})` : `missing column ${d.table}.${d.column} (${d.migration})`,
  );
  const more = report.divergences.length > parts.length ? `, +${report.divergences.length - parts.length} more` : "";
  return `exams database is behind its migrations: ${parts.join(", ")}${more}. Run: npm run db:migrate:exams`;
}

/** A stable identity for one divergence set: same set, same string. */
export function examsSchemaFingerprint(report: ExamsSchemaReport): string {
  return report.divergences
    .map((d) => `${d.kind}:${d.table}.${d.column ?? ""}`)
    .sort()
    .join("|");
}

/** Where the last reported divergence set is remembered. */
export const EXAMS_SCHEMA_STATE = "exams_schema_fingerprint";

export type ExamsSchemaLog = (message: string, meta: { divergences: number }) => void;

/**
 * Report a divergence once per change, not once per run.
 *
 * An instance can legitimately sit behind its migrations for a while - the
 * owner decides when to run them - so an hourly error line would be the same
 * sentence forever, which trains everyone to ignore it. The fingerprint of the
 * current set is kept in `analytics_job_state`: the same set says nothing, a
 * different set is logged and recorded, and a database that comes back into
 * step clears the record and says that once too.
 *
 * Returns what it did, so a caller (and a test) can see the decision. It never
 * throws: a diagnostic that fails must not take down the job that runs it.
 */
export async function reportExamsSchemaDrift(
  examsDb: D1Database | undefined | null,
  stateDb: D1Database | undefined | null,
  log: ExamsSchemaLog,
): Promise<"silent" | "logged" | "recovered" | "unavailable"> {
  if (!examsDb) return "unavailable";
  const report = await checkExamsSchema(examsDb);
  if (!report.checked) return "unavailable";
  const fingerprint = examsSchemaFingerprint(report);

  let previous: string | null = null;
  if (stateDb) {
    try {
      const row = await stateDb.prepare("SELECT value FROM analytics_job_state WHERE name = ?").bind(EXAMS_SCHEMA_STATE).first<{ value: string }>();
      previous = typeof row?.value === "string" && row.value ? row.value : null;
    } catch {
      // No state to compare against: log rather than stay silent.
    }
  }
  if (previous === (fingerprint || null)) return "silent";

  const line = describeExamsSchema(report);
  const outcome = line ? "logged" : "recovered";
  if (line) log(line, { divergences: report.divergences.length });
  else if (previous) log("exams database is back in step with its migrations", { divergences: 0 });

  if (stateDb) {
    try {
      await stateDb
        .prepare(
          "INSERT INTO analytics_job_state (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(EXAMS_SCHEMA_STATE, fingerprint, Date.now())
        .run();
    } catch {
      // A state write that fails costs one repeated line next run, nothing more.
    }
  }
  return outcome;
}
