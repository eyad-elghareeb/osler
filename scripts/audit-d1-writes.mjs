#!/usr/bin/env node
// audit-d1-writes.mjs — pre-deploy guard for D1 daily write-cap accounts.
//
// SQLite table-rebuild migrations (SQLite cannot ALTER a CHECK/LEAD column in
// place) are the recipe CREATE new -> INSERT INTO new SELECT * FROM old ->
// DROP old -> RENAME, followed by one or more CREATE INDEX builds. Every
// copied row AND every index entry bills `rows_written` against D1's daily
// quota. On Writers Free that quota is 100,000 rows/day ACCOUNT-WIDE: a
// rebuild over a 142k-row table once consumed 855k rows (~8.5x the cap) and
// froze every write on the account for the rest of the day (2026-11-09,
// osler-mu61). This script exists so that never happens again.
//
// It statically parses the migration dirs wrangler applies (--remote) and:
//   1. flags every row-copy rebuild (INSERT INTO x SELECT ... FROM) and every
//      CREATE INDEX whose source table the batch also touches,
//   2. prints the per-bill model so a reviewer can weigh scheduling: a
//      copy-rebuild on a table of ~N rows costs roughly N (copy) + N per
//      index, i.e. ~5N for the common copy+2-copy+2-index today shape,
//   3. pairs with an optional live census JSON (--counts) to turn the model
//      into exact numbers (COUNT(*) output from wrangler d1 execute).
//
// Usage:
//   node scripts/audit-d1-writes.mjs <migrations-dir>... [--counts counts.json]
//   (run under cloudflare/worker from the repo root: pass the dirs it wires
//    into migrations/ config, e.g. migrations migrations-sync migrations-exams)
//
// Exit code 0: no unbounded copy-rebuild found.
// Exit code 3: a copy-rebuild was found — review before applying (schedule at
//              the 00:00 UTC cap boundary and pre-count with --counts).

import { readFileSync, existsSync } from "node:fs";
import { readdirSync } from "node:fs";
import { join, basename } from "node:path";

const args = process.argv.slice(2);
const countsIdx = args.indexOf("--counts");
const countsPath = countsIdx === -1 ? null : args[countsIdx + 1] ?? null;
const dirs = args.filter((a, i) => !a.startsWith("--") && i !== countsIdx + 1);

if (!dirs.length) {
  console.error("usage: audit-d1-writes.mjs <migrations-dir>... [--counts counts.json]");
  process.exit(2);
}

const counts = {};
if (countsPath) {
  if (!existsSync(countsPath)) {
    console.error(`counts file not found: ${countsPath}`);
    process.exit(2);
  }
  Object.assign(counts, JSON.parse(readFileSync(countsPath, "utf8")));
}

const INSERT_SELECT = /INSERT\s+(OR\s+\w+\s+)?INTO\s+[`\w]+\s*(\(.*?\))?\s*SELECT\s+.*?FROM\s+[`\w]+/is;
const INSERT_SELECT_G = /INSERT\s+(OR\s+\w+\s+)?INTO\s+[`\w]+\s*(\(.*?\))?\s*SELECT\s+.*?FROM\s+[`\w]+/gis;
const CREATE_INDEX = /CREATE\s+(UNIQUE\s+)?INDEX[\s\S]*?\bON\s+([`\w]+)/i;
const CREATE_TABLE = /CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?([`\w]+)/i;
const CREATE_TABLE_G = /CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?([`\w]+)/gi;
const RENAME_G = /ALTER\s+TABLE\s+[`\w]+\s+RENAME\s+TO\s+([`\w]+)/gi;

function tableName(raw) {
  return String(raw).replace(/[`\s]/g, "");
}

const findings = [];
for (const dir of dirs) {
  const files = existsSync(dir)
    ? readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()
    : [];
  for (const file of files) {
    const sql = readFileSync(join(dir, file), "utf8");
    // Only table-BUILD statements matter; wrap each statement on its own so
    // INSERT...SELECT cannot grab a FROM two statements later.
    const stmts = sql
      .split(/;[\s]*$/m)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of stmts) {
      if (INSERT_SELECT.test(stmt)) {
        // Source table = last table named after SELECT ... FROM (the value
        // source); target = first INSERT INTO target. Get both for the bill.
        const from = stmt.match(/FROM\s+[`\w]+/i)?.[0]?.replace(/^FROM\s+/i, "");
        const to = stmt.match(/INSERT\s+(OR\s+\w+\s+)?INTO\s+[`\w]+/i)?.[0]?.replace(/^.*INTO\s+/i, "");
        findings.push({
          kind: "copy-rebuild",
          dir,
          file: basename(file),
          target: tableName(to ?? "?"),
          source: tableName(from ?? "?"),
          estWrites: null, // fill from counts below
        });
      } else {
        const idx = stmt.match(CREATE_INDEX);
        if (idx) {
          // A CREATE INDEX only bills when the table it lands on is POPULATED
          // at that point in the file: either the index comes after a
          // copy-rebuild chain in the same file, or the target table was not
          // freshly created in this file (indexes over empty fresh tables are
          // free). Tracks rebuilt names through the file's rename chain.
          const before = stmts.slice(0, stmts.indexOf(stmt)).join(";\n");
          const freshTables = [...before.matchAll(CREATE_TABLE_G)].map((m) => tableName(m[2]));
          const rebuilt = new Set();
          for (const m of before.matchAll(INSERT_SELECT_G)) {
            const src = String(m[0]).match(/FROM\s+[`\w]+/i)?.[0]?.replace(/^FROM\s+/i, "");
            if (src) rebuilt.add(tableName(src));
          }
          for (const m of before.matchAll(RENAME_G)) {
            if (rebuilt.size) rebuilt.add(tableName(m[1]));
          }
          const target = tableName(idx[2]);
          const billed = rebuilt.has(target) || !freshTables.includes(target);
          if (billed) {
            findings.push({
              kind: "create-index",
              dir,
              file: basename(file),
              target,
              estWrites: Number.isFinite(counts[target]) ? counts[target] : null,
            });
          }
        }
      }
    }
  }
}

// Bill model: copy-rebuild ~1 write/row; index builds ~1 write/index-per-row.
// A common rebuild = copy + I indexes on a table of N rows => (1 + I) * N.
function fillBills() {
  // Group by file so copy+index share the same source row count.
  for (const f of findings) f.indexesInFile = 0;
  for (const f of findings) {
    if (f.kind === "copy-rebuild") {
      f.indexesInFile = findings.filter((g) => g.file === f.file && g.kind === "create-index").length;
    }
  }
  for (const f of findings) {
    if (f.kind !== "copy-rebuild") continue;
    const n = counts[f.target] ?? counts[f.source];
    if (Number.isFinite(n)) f.estWrites = (1 + f.indexesInFile) * n;
  }
}

fillBills();

// A copy-rebuild's bill already includes the index builds made in its own
// file (same rebuilt table), so skip those standalone findings — otherwise
// the same rows would be charged twice.
const doubleBilled = new Set();
for (const f of findings) {
  if (f.kind === "copy-rebuild" && f.estWrites != null) doubleBilled.add(f.file);
}
for (const f of findings.filter((g) => g.kind === "create-index" && doubleBilled.has(g.file))) {
  f.estWrites = null; // already inside the copy-rebuild bill
}

const total = findings.reduce((a, f) => a + (f.estWrites ?? 0), 0);
const risky = findings.filter((f) => f.kind === "copy-rebuild" || f.estWrites);

console.log("== D1 write-cap bill report ==");
if (!findings.length) {
  console.log("No billed statements found — clean batch.");
  process.exit(0);
}
const cap = counts.__cap ?? 100_000;
const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString("en-US") : "unknown");
for (const f of findings) {
  const line = `[${f.kind}] ${f.file} (${f.dir}) -> target ${f.target}` +
    (f.source && f.source !== f.target ? ` <- source ${f.source}` : "") +
    (f.estWrites != null ? ` est. writes=+${fmt(f.estWrites)}` : "") +
    (f.indexesInFile ? ` (+${f.indexesInFile} index builds in file)` : "");
  console.log(line);
}
if (Number.isFinite(total) && total > 0) {
  const share = ((total / cap) * 100).toFixed(1);
  console.log(`-- Batch total est. writes: ${fmt(total)} (${share}% of a ${cap.toLocaleString("en-US")} daily cap)`);
}
if (risky.length) {
  console.log("\n!! Copy-rebuild migrations present. Before applying on a live account:");
  console.log("   1. Pre-count the source tables (wrangler d1 execute ... SELECT COUNT(*)).");
  console.log("   2. Schedule the batch immediately AFTER the 00:00 UTC cap reset,");
  console.log("      before student traffic — never mid-day.");
  console.log("   3. On Free plans, prefer off-peak application or split the rebuild.");
  process.exit(3);
}
process.exit(0);
