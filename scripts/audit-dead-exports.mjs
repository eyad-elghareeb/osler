#!/usr/bin/env node
/**
 * Exported names nothing references, held at zero -
 * `npm run audit:dead-exports`.
 *
 * Dead exports accumulate quietly: a type outlives the function that returned
 * it, a helper outlives its last caller, and each one is a name a reader has
 * to rule out before trusting the module's real surface. Rounds of manual
 * cleanup removed them by the dozen; this is the ratchet that keeps the count
 * where those rounds left it, so the next one is caught by the build instead
 * of by another sweep.
 *
 * What counts as dead, exactly: an `export` declaration under `src/` (outside
 * `src/app/`, whose exports are Next.js route conventions the framework
 * calls) or `plugins/` (official plugin + host code) whose name occurs
 * nowhere else in the code corpus - `src/`, `plugins/`, `scripts/` and
 * `cloudflare/` - and not even a second time in its own file.
 * That last clause is the line between dead and merely over-exported: a
 * `*Props` interface used by its own component is exported wider than it
 * needs to be, but it is not dead code, and failing the build on hundreds of
 * those would train everyone to ignore this audit. Over-exported names are
 * counted and reported, never failed.
 *
 * What this cannot see, stated so nobody over-trusts it: a name referenced
 * only as a string (a dynamic lookup, a worker entrypoint the runtime calls
 * by name) reads as dead here, and a name that happens to share a word with
 * unrelated code elsewhere reads as used. Both errors are conservative in
 * opposite directions; the failure message names the file so a human can
 * judge the one case in front of them. Barrel re-exports (`export { x } from
 * ...`, `export * from ...`) are not declarations and are not scanned: the
 * name in the barrel counts as a reference to the original, and the barrel's
 * own surface is the module's deliberate API.
 */
const CLAIM = "source: export declarations under src outside src/app and under plugins, and every occurrence of each exported name across src, plugins, scripts and cloudflare as written";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["node_modules", ".next", ".next-e2e", "out", ".git", ".wrangler", "dist"]);

function walk(dir, extensions, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, extensions, out);
    else if (extensions.some((ext) => entry.name.endsWith(ext))) out.push(path);
  }
  return out;
}

const srcFiles = [
  ...walk(join(ROOT, "src"), [".ts", ".tsx"]),
  ...walk(join(ROOT, "plugins"), [".ts", ".tsx"]),
];
const corpusFiles = [
  ...srcFiles,
  ...walk(join(ROOT, "scripts"), [".mjs", ".js", ".ts"]),
  // Plugin-owned tests/scripts live in plugins/<name>/tests|scripts;
  // their references count exactly like scripts/ references did.
  ...walk(join(ROOT, "plugins"), [".mjs", ".js"]),
  ...walk(join(ROOT, "cloudflare"), [".ts"]),
];
const corpus = new Map(corpusFiles.map((file) => [file, readFileSync(file, "utf8")]));

// One pass: word -> the files it occurs in. A per-name corpus scan is
// O(exports x corpus) and took ~40s in the prototype; this is one read of
// each file and a set lookup per export.
const wordFiles = new Map();
for (const [file, text] of corpus) {
  for (const word of new Set(text.match(/[A-Za-z_$][\w$]*/g) || [])) {
    let files = wordFiles.get(word);
    if (!files) wordFiles.set(word, (files = new Set()));
    files.add(file);
  }
}

const DECLARATION =
  /^export\s+(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;

let scanned = 0;
let overExported = 0;
const dead = [];
for (const file of srcFiles) {
  const rel = relative(ROOT, file);
  if (rel.startsWith(join("src", "app") + "/")) continue;
  const text = corpus.get(file);
  for (const match of text.matchAll(DECLARATION)) {
    const name = match[1];
    scanned += 1;
    const files = wordFiles.get(name) || new Set();
    if ([...files].some((other) => other !== file)) continue;
    const ownOccurrences = (text.match(new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`, "g")) || []).length;
    if (ownOccurrences <= 1) dead.push(`${rel}: ${name}`);
    else overExported += 1;
  }
}

if (dead.length) {
  console.error(`audit:dead-exports - ${dead.length} exported name(s) referenced nowhere:`);
  for (const entry of dead) console.error(`  ${entry}`);
  console.error(
    "  Delete the declaration, or reference it. If the runtime calls it by name\n" +
      "  (a string lookup this audit cannot see), say so in a comment beside it\n" +
      "  naming the caller - that comment is the reference this scan reads.",
  );
  process.exit(1);
}
console.log(
  `audit:dead-exports ok: ${scanned} exports scanned, 0 dead ` +
    `(${overExported} used only in their own file, reported not failed)`,
);
