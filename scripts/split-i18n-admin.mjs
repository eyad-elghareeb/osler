/**
 * One-time mechanical split: move the admin.* i18n rows from the main
 * dictionaries (src/lib/osler/i18n/{en,ar}.ts) into companion admin
 * dictionaries ({en-admin,ar-admin}.ts).
 *
 * Parser: the same row-regex the i18n audit uses (flat `"key": value` with
 * optional concatenation), which provably finds all 4128 rows. Each row keeps
 * its original text; main-file output slices the ORIGINAL body verbatim per
 * row (row + its trailing separator gap), so kept rows keep their comments
 * and commas; the admin file is rebuilt with standard formatting.
 *
 * Student-reachable admin.* keys (referenced outside the admin trees —
 * API-tokens settings section, milkdown editor toasts, profile role badge)
 * stay in the eager tables so those users never wait on the admin chunk.
 *
 * Usage: node scripts/split-i18n-admin.mjs [--apply]   (dry-run prints stats)
 */
import fs from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APPLY = process.argv.includes("--apply");
const DIR = join(ROOT, "src/lib/osler/i18n");

/* ── 1. determine student-reachable admin.* keys (outside admin trees) ── */

const files = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (/\.(ts|tsx)$/.test(e.name) && !full.replace(/\\/g, "/").includes("/admin/")) files.push(full);
  }
}
walk(join(ROOT, "src"));

const studentKeys = new Set();
for (const f of files) {
  const src = fs.readFileSync(f, "utf8");
  for (const m of src.matchAll(/\bt\(\s*"`?admin\.([\w.]+)`?/g)) studentKeys.add(`admin.${m[1]}`);
  for (const m of src.matchAll(/(?:labelKey|stepsKey)\s*:\s*"(admin\.[\w.]+)"/g)) studentKeys.add(m[1]);
}
console.log(`student-reachable admin.* keys: ${studentKeys.size}`);

/* ── 2. parse rows (audit regex: exact index ranges, non-overlapping) ─── */

const ROW = /"((?:[^"\\]|\\.)+)"\s*:\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')(?:\s*\+\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))*/g;

/** Parse the body of `export const <name> = { … }` into row records. */
function parseBody(src, exportName) {
  const declStart = src.indexOf(`export const ${exportName}`);
  if (declStart < 0) throw new Error(`no export const ${exportName}`);
  const open = src.indexOf("{", declStart);
  let depth = 0, bodyEnd = -1;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) { bodyEnd = i; break; } }
  }
  const body = src.slice(open + 1, bodyEnd);
  const rows = [];
  for (const m of body.matchAll(ROW)) {
    rows.push({ key: m[1], text: m[0], from: m.index, to: m.index + m[0].length });
  }
  return { body, bodyEnd, rows };
}

for (const [mainFile, mainExport, adminExport] of
  [["en.ts", "en", "enAdmin"], ["ar.ts", "ar", "arAdmin"]]) {
  const mainPath = join(DIR, mainFile);
  const src = fs.readFileSync(mainPath, "utf8");
  const { body, bodyEnd, rows } = parseBody(src, mainExport);
  const movedIdx = [];
  let movedRows = 0, keptStudent = 0;
  rows.forEach((r) => {
    if (!r.key.startsWith("admin.")) return;
    if (studentKeys.has(r.key)) { keptStudent++; return; }
    movedIdx.push(r);
    movedRows++;
  });
  console.log(`${mainFile}: ${rows.length} rows → move ${movedRows}, keep ${keptStudent} student-reachable`);

  if (!APPLY) continue;

  // Slice each contiguous run of moved rows as [first.from → last.to), then
  // (when the run is followed by a kept row) repair the boundary: keep the
  // trailing gap after the removed run, minus its leading comma — the main
  // file's previous kept row already carries its own separator comma, and the
  // gap may hold comments that belong to the following kept section.
  // Merge consecutive moved rows into contiguous runs. Runs must consist of
  // immediately adjacent body rows — a kept (student-reachable) row breaks
  // the run, ironically exactly what the slice boundaries used to swallow.
  const slices = [];
  for (let r = 0; r < rows.length; r++) {
    if (!movedIdx.includes(rows[r])) continue;
    const runStart = rows[r];
    let runLast = rows[r];
    while (r + 1 < rows.length && movedIdx.includes(rows[r + 1])) {
      r++;
      runLast = rows[r];
    }
    slices.push({ from: runStart.from, to: runLast.to });
  }

  // Rebuild body with moved rows removed (+ trailing-gap repair).
  const moves = [...slices].sort((a, b) => b.from - a.from);
  let out = body;
  for (const s of moves) {
    const nextRowStart = rows.find((r) => r.from >= s.to)?.from ?? body.length;
    const gap = body.slice(s.to, nextRowStart);
    const repairedGap = gap.replace(/^\s*,/, "");
    // Replace [s.from, nextRowStart) — the run AND its trailing gap — with
    // just the repaired gap, so the separated comma does not double up with
    // the previous kept row's own separator.
    out = out.slice(0, s.from) + repairedGap + out.slice(nextRowStart);
  }
  fs.writeFileSync(mainPath, src.slice(0, src.indexOf("{", src.indexOf(`export const ${mainExport}`)) + 1) + out + src.slice(bodyEnd), "utf8");

  // Standard-formatted admin dictionary.
  const adminSrc = `/**
 * Osler i18n — ADMIN dictionary (${mainExport === "en" ? "English" : "Arabic"}).
 *
 * Split from the main dictionary by the admin.* key namespace: these keys are
 * only read on admin surfaces (content studio, review queue, tickets, audit),
 * so they load on demand via ensureAdminStrings instead of costing every
 * student session their bytes and parse time. Student-reachable keys (API
 * tokens section, markdown editor toasts, profile role badge) stay in the
 * main dictionary. scripts/audit-i18n-parity.mjs enforces en/ar parity.
 */

export const ${adminExport} = {
${movedIdx.map((r) => `    ${r.text},`).join("\n")}
} as const;
`;
  fs.writeFileSync(join(DIR, mainFile.replace(".ts", "-admin.ts")), adminSrc, "utf8");
}
console.log(APPLY ? "written." : "dry-run only (pass --apply).");
