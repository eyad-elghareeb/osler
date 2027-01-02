#!/usr/bin/env node
/**
 * Imported names nothing in the file references, held at zero -
 * `npm run audit:dead-imports`.
 *
 * The seam refactors split big files by copying the whole import block
 * into every piece, and `no-unused-vars` is off in the eslint config, so
 * nothing ever complained: review r8 counted 932 dead named imports
 * across src, plugins and the worker (276 in the worker entry alone,
 * whole copied blocks in the exams-admin and flashcard-studio splits).
 * Each one is a name a reader has to rule out, and a module edge the
 * bundler has to prove shakeable before it can drop it. This is the
 * ratchet that keeps the count where the r8 sweep left it.
 *
 * What counts as dead, exactly: a named import (including inline
 * `type` specifiers and the named half of a default+named import) in a
 * .ts/.tsx file under src, plugins or cloudflare/worker/src whose
 * local name occurs nowhere else in that file outside its import
 * statements. A mention in a comment or a string counts as a use -
 * conservative on purpose, so the audit never asks for a removal a
 * human would have to second-guess. Side-effect imports
 * (`import "./x"`), default imports and namespace imports are not
 * scanned: their whole point can be invisible to a name search.
 *
 * What this cannot see, stated so nobody over-trusts it: a name used
 * only through a computed lookup reads as dead here, and a dead name
 * that happens to share a word with unrelated code in the same file
 * reads as used. The failure message names the file and the import so
 * a human can judge the one case in front of them.
 */
const CLAIM = "source: named import specifiers in .ts/.tsx files under src, plugins and cloudflare/worker/src, and every occurrence of each local name in its own file outside the import statements, as written";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["node_modules", ".next", ".next-e2e", "out", ".git", ".wrangler", "dist"]);

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

const files = [
  ...walk(join(ROOT, "src")),
  ...walk(join(ROOT, "plugins")),
  ...walk(join(ROOT, "cloudflare/worker/src")),
];

const IMPORT_RE = /import\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]+)\}\s+from\s+["']([^"']+)["'];?/g;

let scanned = 0;
const dead = [];
for (const file of files) {
  const source = readFileSync(file, "utf8");
  const imports = [];
  let match;
  IMPORT_RE.lastIndex = 0;
  while ((match = IMPORT_RE.exec(source))) {
    imports.push({ names: match[1], module: match[2], full: match[0] });
  }
  if (!imports.length) continue;
  let rest = source;
  for (const imp of imports) rest = rest.replace(imp.full, "");
  for (const imp of imports) {
    for (const raw of imp.names.split(",")) {
      const specifier = raw.trim().replace(/^type\s+/, "");
      if (!specifier) continue;
      const local = specifier.includes(" as ") ? specifier.split(" as ")[1].trim() : specifier;
      if (!/^[A-Za-z_$][\w$]*$/.test(local)) continue;
      scanned += 1;
      const use = new RegExp(`\\b${local.replace(/\$/g, "\\$")}\\b`);
      if (!use.test(rest)) dead.push(`${relative(ROOT, file)}: ${local} (from "${imp.module}")`);
    }
  }
}

if (dead.length) {
  console.error(`audit:dead-imports FAILED - ${dead.length} imported name(s) nothing references:`);
  for (const line of dead.slice(0, 50)) console.error(`  ${line}`);
  if (dead.length > 50) console.error(`  ... and ${dead.length - 50} more`);
  console.error("Remove the specifier (and the import, if it empties); a name kept for a side effect belongs in a side-effect import with a comment saying why.");
  process.exit(1);
}
console.log(`audit:dead-imports ok: ${scanned} named imports scanned across ${files.length} files, 0 dead`);
console.log(CLAIM);
