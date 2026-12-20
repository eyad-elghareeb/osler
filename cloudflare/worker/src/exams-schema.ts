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

/** Never throws. A failing probe reports itself rather than the request. */
export async function checkExamsSchema(db: D1Database | undefined | null): Promise<ExamsSchemaReport> {
  if (!db) return { ok: true, checked: false, divergences: [] };
  try {
    const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    const present = new Set((tables.results ?? []).map((r) => r.name));
    const divergences: ExamsSchemaDivergence[] = [];

    for (const { table, migration } of EXPECTED_EXAM_TABLES) {
      if (!present.has(table)) divergences.push({ kind: "table", table, migration });
    }

    // One PRAGMA per table that exists; a missing table is already reported, and
    // asking for its columns would only add noise.
    const columnsByTable = new Map<string, Set<string>>();
    for (const { table } of EXPECTED_EXAM_TABLES) {
      if (!present.has(table)) continue;
      const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
      columnsByTable.set(table, new Set((info.results ?? []).map((r) => r.name)));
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
