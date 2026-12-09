#!/usr/bin/env node
/**
 * Guard the lazy boundary around the PDF export engine.
 *
 * `@/lib/osler/pdf` (index.ts) is a thin barrel: it imports jsPDF as a *type*
 * and loads every generator with `await import("./generators/…")`, so a
 * component that imports `generateResultsPdf` from it pulls ~140 lines, not
 * jsPDF plus the fonts, the shaper and the drawing layer. That is the reason
 * the export engine does not sit in every route's bundle, and it is one
 * careless import away from being untrue.
 *
 * Two invariants:
 *   1. the barrel stays free of static engine imports: `jspdf`, `./doc` (the
 *      only module that imports jsPDF at runtime) and `./generators/*`;
 *   2. nothing under src/components or src/app imports those directly instead
 *      of going through the barrel.
 *
 * `./fonts`, `./icons` and `./download` are deliberately allowed: each imports
 * jsPDF as a *type* only, so they cost a few hundred bytes of helpers, not the
 * engine.
 *
 * Type-only imports are erased at build time and are allowed everywhere.
 *
 * Usage: node scripts/audit-lazy-pdf.mjs
 * Exit code 1 when an invariant is broken.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const BARREL = "src/lib/osler/pdf/index.ts";
const ENGINE_MODULES = ["jspdf", "./doc", "./generators/"];
const CONSUMER_DIRS = ["src/components", "src/app"];
const DIRECT_IMPORT = /from\s+["'](@\/lib\/osler\/pdf\/(doc|generators\/[^"']+)|jspdf)["']/;

const files = [];
const walk = (dir) => {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(ts|tsx)$/.test(path)) files.push(path);
  }
};
for (const dir of CONSUMER_DIRS) walk(dir);

const isTypeOnly = (line) => /^\s*import\s+type\b/.test(line);
const isDynamic = (line) => /\bimport\s*\(/.test(line);
const isComment = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);

const violations = [];

const barrel = readFileSync(BARREL, "utf8");
barrel.split("\n").forEach((line, index) => {
  if (isTypeOnly(line) || isDynamic(line) || isComment(line)) return;
  const match = line.match(/from\s+["']([^"']+)["']/);
  if (!match) return;
  const source = match[1];
  if (ENGINE_MODULES.some((m) => source === m || source.startsWith(m))) {
    violations.push({ file: BARREL, line: index + 1, text: line.trim(), why: "the barrel statically imports the engine" });
  }
});

for (const file of files) {
  const source = readFileSync(file, "utf8");
  source.split("\n").forEach((line, index) => {
    if (isTypeOnly(line) || isDynamic(line) || isComment(line)) return;
    if (!DIRECT_IMPORT.test(line)) return;
    violations.push({ file: relative(".", file), line: index + 1, text: line.trim(), why: "imports an engine module directly" });
  });
}

if (violations.length === 0) {
  console.log(`ok: the export engine stays lazy behind ${BARREL} (${files.length} consumer files checked)`);
  process.exit(0);
}
console.error(`lazy-boundary violations (${violations.length}):`);
for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.why}\n    ${v.text}`);
process.exit(1);
