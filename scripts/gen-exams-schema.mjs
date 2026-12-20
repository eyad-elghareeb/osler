#!/usr/bin/env node
/**
 * Generate the expected shape of the exams database from its migrations.
 *
 * `cloudflare/worker/migrations-exams/` is the canonical schema (0001 through
 * 0005 today), and `exams.ts` also builds the same tables in code. Two
 * implementations of one schema drift; the numbered one is the source of truth,
 * so this reads it and emits the shape the runtime check compares against.
 *
 *   npm run gen:exams-schema     rewrite the generated file
 *   npm run audit:exams-schema   fail when it has drifted (prebuild runs it)
 *
 * Only what a check can verify is generated: tables, columns and the migration
 * that supplies each. A backfill (0004) is data, not shape - a shape check
 * cannot stand in for it, and this file must not pretend otherwise.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const DIR = join(root, "cloudflare/worker/migrations-exams");
const OUT = join(root, "cloudflare/worker/src/exams-schema.expected.ts");

/** Column names a CREATE TABLE body declares, skipping constraint clauses. */
function columnsOf(body) {
  const skip = /^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT|KEY)\b/i;
  const out = [];
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("--")) continue;
    if (skip.test(trimmed)) continue;
    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+/);
    if (m) out.push(m[1]);
  }
  return out;
}

export function readExpected() {
  const tables = [];
  const columns = [];
  const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    const sql = readFileSync(join(DIR, file), "utf8").replace(/--[^\n]*/g, "");
    for (const m of sql.matchAll(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*?)\n\)/gi)) {
      const table = m[1];
      if (!tables.some((t) => t.table === table)) tables.push({ table, migration: file });
      for (const column of columnsOf(m[2])) {
        if (!columns.some((c) => c.table === table && c.column === column)) columns.push({ table, column, migration: file });
      }
    }
    for (const m of sql.matchAll(/ALTER TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+([A-Za-z_][A-Za-z0-9_]*)/gi)) {
      const [, table, column] = m;
      if (!columns.some((c) => c.table === table && c.column === column)) columns.push({ table, column, migration: file });
    }
  }
  if (!tables.length) throw new Error("migrations-exams: no CREATE TABLE found - the generator would emit nothing");
  return { tables, columns, files };
}

export function render({ tables, columns }) {
  const rows = (list) => list.map((r) => `  ${JSON.stringify(r)},`).join("\n");
  return `// GENERATED FILE - do not edit by hand.
//
// Source of truth: cloudflare/worker/migrations-exams/*.sql, the numbered
// migrations for the dedicated exams database. Regenerate with
// \`npm run gen:exams-schema\`; \`npm run audit:exams-schema\` fails when this
// file and the migrations disagree.
//
// Shape only. Migration 0004 is a data backfill and cannot be checked here;
// nothing in this file stands in for it.

/** Tables the exams database must have, and the migration that creates each. */
export const EXPECTED_EXAM_TABLES: { table: string; migration: string }[] = [
${rows(tables)}
];

/** Columns each table must have, and the migration that adds each. */
export const EXPECTED_EXAM_COLUMNS: { table: string; column: string; migration: string }[] = [
${rows(columns)}
];
`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const data = readExpected();
  const next = render(data);
  if (process.argv.includes("--check")) {
    const current = readFileSync(OUT, "utf8");
    if (current !== next) {
      console.error("audit:exams-schema - exams-schema.expected.ts is stale. Run: npm run gen:exams-schema");
      process.exit(1);
    }
    console.log(`audit:exams-schema - in step with ${data.files.length} migrations`);
    process.exit(0);
  }
  writeFileSync(OUT, next);
  console.log(`gen:exams-schema - ${data.tables.length} tables, ${data.columns.length} columns from ${data.files.length} migrations`);
}
