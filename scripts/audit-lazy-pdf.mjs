#!/usr/bin/env node
/**
 * Which client modules pull the PDF engine into their bundle?
 *
 * `@/lib/osler/pdf` is the export engine: jsPDF plus the fonts, the shaper and
 * the whole drawing layer. Components that export a PDF import it, and a static
 * import puts all of it in the bundle of the route that mounts them, whether or
 * not anyone exports anything on that visit.
 *
 * The rule this audits: a component reaches the engine through
 * `await import("@/lib/osler/pdf")` inside the handler that exports, so the
 * engine is fetched when an export actually starts. Type-only imports are fine
 * (they are erased at build time).
 *
 * Usage: node scripts/audit-lazy-pdf.mjs [dir]   (default: src)
 * Exit code 1 when a static value import is found.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.argv[2] ?? "src";
const ENGINE = /from\s+["']@\/lib\/osler\/pdf(\/[^"']*)?["']/;

const files = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(ts|tsx)$/.test(path)) files.push(path);
  }
};
walk(root);

const violations = [];
for (const file of files) {
  const source = readFileSync(file, "utf8");
  source.split("\n").forEach((line, index) => {
    const match = line.match(ENGINE);
    if (!match) return;
    if (/^\s*import\s+type\b/.test(line)) return;
    if (/\bimport\s*\(/.test(line)) return;
    if (/^\s*\/\//.test(line)) return;
    violations.push({ file: relative(root, file), line: index + 1, text: line.trim() });
  });
}

if (violations.length === 0) {
  console.log(`ok: no static import of the PDF engine under ${root}/`);
  process.exit(0);
}
console.error(`static imports of @/lib/osler/pdf (${violations.length}):`);
for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.text}`);
process.exit(1);
