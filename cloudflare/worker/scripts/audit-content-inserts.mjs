#!/usr/bin/env node
/**
 * Audit: every `INSERT INTO content_objects` names only real columns.
 *
 * This runs as a plain node script, not a vitest test, because the suite runs
 * inside workerd (`@cloudflare/vitest-pool-workers`) where host filesystem
 * reads are not available — the same reason the app repo keeps
 * `scripts/check-route-ready.mjs` outside its (absent) frontend test runner.
 *
 * Why it matters: an unknown column makes SQLite reject the statement at
 * RUNTIME, not at build time. Every adopt insert is wrapped in a catch that
 * files the message under `errors[]`, so the visible failure is a clean-looking
 * run that reports "adopted 0" with no reason attached. That is exactly what a
 * stray `published_at` in the MCP folder-import inserts did.
 *
 * Also checks the registry guard: an adopt INSERT must be guarded by
 * `WHERE NOT EXISTS (… published_r2_key = ?)` unless it creates a draft with no
 * student-facing key (drafts have nothing to collide on).
 *
 * Usage: node scripts/audit-content-inserts.mjs   (exit 1 on any failure)
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = join(ROOT, "migrations");
/**
 * Every product source file, not a hand-kept list of three.
 *
 * This audit used to read index.ts, mcp/tools.ts and mcp/index.ts by name. When
 * the index-seams refactor moved the shared registry-writing INSERT out of
 * index.ts into its own module, the audit stopped seeing one of the three and
 * its floor caught it - the same blindness the other eight worker-source guards
 * had, in the one script nobody had repointed. Reading the tree means a
 * statement that moves is still found, and the `rel` in every message stays
 * accurate because each file is still read on its own.
 *
 * Tests are excluded deliberately: they build SQL fixtures, and a fixture is
 * not a statement that ships.
 */
function sourceFiles() {
  const out = [];
  for (const dir of ["src", "src/mcp"]) {
    for (const f of readdirSync(join(ROOT, dir))) {
      if (f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".d.ts")) out.push(`${dir}/${f}`);
    }
  }
  return out.sort();
}
const SOURCES = sourceFiles();

const failures = [];
const fail = (msg) => failures.push(msg);

/** Columns of content_objects, read from the migrations — never a hand-kept
 *  copy, which is the very thing that drifts. */
function schemaColumns() {
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
  const cols = new Set();
  for (const f of files) {
    const sql = readFileSync(join(MIGRATIONS, f), "utf8");
    const m = sql.match(/CREATE TABLE IF NOT EXISTS content_objects\s*\(([\s\S]*?)\n\)\s*;/);
    if (m) {
      for (const line of m[1].split("\n")) {
        const cm = line.trim().match(/^([a-z_][a-z0-9_]*)\s+(TEXT|INTEGER|REAL|BLOB)/i);
        if (cm) cols.add(cm[1].toLowerCase());
      }
    }
    for (const am of sql.matchAll(/ALTER TABLE content_objects\s+ADD COLUMN\s+([a-z_][a-z0-9_]*)/gi)) {
      cols.add(am[1].toLowerCase());
    }
  }
  return cols;
}

/** Every content_objects INSERT in the source. Statements are built across
 *  string concatenations, so adjacent literals are joined before matching. */
function insertStatements() {
  const out = [];
  for (const rel of SOURCES) {
    const flat = readFileSync(join(ROOT, rel), "utf8").replace(/"\s*\+\s*"/g, "");
    // Capture to the statement's own terminator so a trailing WHERE NOT EXISTS
    // guard stays inside `tail` — cutting at WHERE would make the guard check
    // vacuously fail.
    for (const m of flat.matchAll(/INSERT INTO content_objects\s*\(([^)]*)\)([\s\S]{0,800}?)(?=[";])/g)) {
      out.push({ rel, cols: m[1], tail: m[2] });
    }
  }
  return out;
}

const cols = schemaColumns();

if (cols.size < 10) fail(`schema parse looks wrong — only ${cols.size} columns found for content_objects`);
for (const required of ["id", "r2_key_base", "published_r2_key", "origin_r2_key", "target_path"]) {
  if (!cols.has(required)) fail(`schema is missing expected column ${required}`);
}

const inserts = insertStatements();
const publishInserts = inserts.filter((i) => i.cols.includes("published_r2_key"));

if (inserts.length < 5) fail(`only found ${inserts.length} content_objects INSERTs — the audit is probably not matching`);
// Three statements cover four paths: the HTTP backfill and adopt-folder share
// one `adoptInsertStmt` helper in index.ts, and each MCP tool has its own.
if (publishInserts.length < 3) fail(`only found ${publishInserts.length} registry-writing INSERTs — expected at least 3 (the shared HTTP helper + MCP backfill_folder + MCP adopt_folder)`);

for (const { rel, cols: list, tail } of inserts) {
  const names = list.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean);
  for (const n of names) {
    if (!cols.has(n)) fail(`${rel}: INSERT names unknown column \`${n}\` — SQLite throws at runtime and the caller files it under errors[]`);
  }
  // Every insert names its cohort: the column default is 'default', so an
  // insert that omits it registers the pack in the wrong batch while its
  // bytes land under the request cohort's prefix — exactly what
  // duplicate_content_object did until security round 9.
  if (!names.includes("cohort_id")) {
    fail(`${rel}: INSERT does not name cohort_id — the row would register in the 'default' cohort whatever batch its bytes belong to`);
  }
  if (names.includes("published_r2_key") && !/WHERE NOT EXISTS \(SELECT 1 FROM content_objects WHERE published_r2_key = \?(?: AND cohort_id = \?)?(?: AND COALESCE\(semester_id, ''\) = '')?\)/.test(tail)) {
    fail(`${rel}: registry-writing INSERT is not guarded by NOT EXISTS on published_r2_key — two concurrent runs can adopt one pack twice`);
  }
  // Placeholder count must match the number of bound columns. Inline literals
  // ('en', 'published', 'draft') legitimately take no placeholder, so subtract
  // them rather than comparing against the raw column count. Two shapes exist:
  // `VALUES (…)` and the guarded `SELECT ?, … WHERE NOT EXISTS (…)`, whose
  // SELECT has no parentheses of its own.
  const stmt = `${list}) ${tail}`;
  const valueList =
    stmt.match(/VALUES\s*\(([^)]*)\)/i)?.[1] ?? stmt.match(/SELECT\s+([\s\S]*?)\s+WHERE\s+NOT\s+EXISTS/i)?.[1];
  if (valueList === undefined) {
    fail(`${rel}: could not parse the value list of an INSERT into content_objects — the audit needs updating`);
  } else {
    const placeholders = (valueList.match(/\?/g) || []).length;
    const literals = (valueList.match(/'[^']*'/g) || []).length;
    if (placeholders !== names.length - literals) {
      fail(`${rel}: INSERT lists ${names.length} columns (${literals} inline literal(s)) but binds ${placeholders} placeholder(s)`);
    }
  }
}

if (failures.length) {
  console.error("audit:content-inserts — FAILED\n");
  for (const f of failures) console.error(`  - ${f}`);
  console.error(`\n${failures.length} failure(s)`);
  process.exit(1);
}

console.log(
  `OK  - ${inserts.length} content_objects INSERTs (${publishInserts.length} registry-writing) name real columns and are guard-checked`,
);
