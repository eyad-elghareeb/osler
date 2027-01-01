/**
 * i18n parity audit: en ↔ ar.
 *
 * Two failure modes, both of which ship silently because a missing key just
 * renders the raw key or falls back to English:
 *  - a key present in one language and not the other;
 *  - a key present in both but with a DIFFERENT set of `{interpolation}`
 *    placeholders, which renders "Welcome, undefined" in one language.
 *
 * Reads the real dictionaries (flat `export const en = { "k": "v" }`) rather
 * than a manifest, so it cannot drift from what ships.
 *
 * Usage: node scripts/audit-i18n-parity.mjs [--verbose]   (exit 1 on failure)
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve, dirname, relative, sep, basename } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERBOSE = process.argv.includes("--verbose");

/** Flat `"key": value` pairs. Values are single- or double-quoted (the
 *  dictionary uses single quotes when the text contains a double quote, e.g.
 *  'Type "DELETE" to confirm') and may be concatenated across lines, so both
 *  quote styles must be read or a key silently disappears from the audit. */
function parse(src, name) {
  const start = src.indexOf(`const ${name}`);
  if (start < 0) throw new Error(`no \`export const ${name}\` in the dictionary`);
  const open = src.indexOf("{", start);
  let depth = 0;
  let end = open;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = src.slice(open + 1, end);
  const Q = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')`;
  const out = new Map();
  const re = new RegExp(String.raw`"((?:[^"\\]|\\.)*)"\s*:\s*(${Q}(?:\s*\+\s*${Q})*)`, "g");
  let m;
  while ((m = re.exec(body))) out.set(m[1], m[2]);
  return out;
}

/** `{name}` placeholders in a concatenated value expression. */
function placeholders(expr) {
  const text = [...expr.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)]
    .map((x) => x[1] ?? x[2])
    .join("");
  return new Set([...text.matchAll(/\{(\w+)\}/g)].map((x) => x[1]));
}

const en = parse(readFileSync(join(ROOT, "src/lib/osler/i18n/en.ts"), "utf8"), "en");
const ar = parse(readFileSync(join(ROOT, "src/lib/osler/i18n/ar.ts"), "utf8"), "ar");

const failures = [];

// The admin.* namespace lives in companion dictionaries loaded on demand by
// admin surfaces. They must satisfy the same en/ar parity guarantees, so the
// audit parses and MERGES them into the language sets before every check.
const companionFiles = [
  "en-admin.ts",
  "ar-admin.ts",
  "en-walkthrough.ts",
  "ar-walkthrough.ts",
].map((name) => join(ROOT, "src/lib/osler/i18n", name)).filter(existsSync);
// File name -> the export it holds. A namespace split out of the eager
// dictionary keeps its parity guarantees, so it is parsed and merged here.
const companionExports = {
  "en-admin": "enAdmin",
  "ar-admin": "arAdmin",
  "en-walkthrough": "enWalkthrough",
  "ar-walkthrough": "arWalkthrough",
};
for (const f of companionFiles) {
  const base = basename(f).replace(".ts", "");
  const table = parse(readFileSync(f, "utf8"), companionExports[base]);
  const langSet = base.startsWith("en") ? en : ar;
  for (const [k, v] of table) {
    if (langSet.has(k)) failures.push(`duplicate key ${k} in ${basename(f)} and the main dictionary`);
    else langSet.set(k, v);
  }
}

// Plugin-local copy: a plugin may keep its own strings in
// plugins/<name>/src/strings.ts (EN + AR tables) instead of the host
// dictionaries — plugin-specific copy belongs in the plugin folder.
// Those tables get the same parity/placeholder/used-key guarantees:
// merge them into the language sets, refusing duplicates with the
// host dictionaries.
for (const entry of readdirSync(join(ROOT, "plugins"), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const stringsPath = join(ROOT, "plugins", entry.name, "src", "strings.ts");
  if (!existsSync(stringsPath)) continue;
  const src = readFileSync(stringsPath, "utf8");
  for (const [tableName, langSet] of [["EN", en], ["AR", ar]]) {
    for (const [k, v] of parse(src, tableName)) {
      if (langSet.has(k)) failures.push(`duplicate key ${k} in plugins/${entry.name}/src/strings.ts and the host dictionary`);
      else langSet.set(k, v);
    }
  }
}

/**
 * Every `t("…")` key used in source must exist. Parity alone cannot catch this:
 * a component can reference a key that was never added to either dictionary and
 * both tables stay perfectly in step. `t()` falls back to the key itself, so the
 * UI quietly shows `admin.foo.bar` where it should show a label.
 */
function sourceFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, acc);
    else if (/\.(ts|tsx)$/.test(entry.name) && !full.includes(`${sep}__tests__`)) acc.push(full);
  }
  return acc;
}

const usedKeys = new Map(); // key -> first file that references it
for (const file of [...sourceFiles(join(ROOT, "src")), ...sourceFiles(join(ROOT, "plugins"))]) {
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(/\bt\(\s*"([a-z][\w.]+)"/g)) {
    if (!usedKeys.has(m[1])) usedKeys.set(m[1], relative(ROOT, file));
  }
}
const unknown = [...usedKeys].filter(([k]) => !en.has(k));
for (const [key, file] of unknown) failures.push(`t("${key}") used in ${file} but absent from both dictionaries`);

for (const [key] of en) {
  if (!ar.has(key)) failures.push(`missing in ar: ${key}`);
}
for (const [key] of ar) {
  if (!en.has(key)) failures.push(`missing in en: ${key}`);
}
for (const [key, enVal] of en) {
  const arVal = ar.get(key);
  if (!arVal) continue;
  const a = placeholders(enVal);
  const b = placeholders(arVal);
  const onlyEn = [...a].filter((p) => !b.has(p));
  const onlyAr = [...b].filter((p) => !a.has(p));
  if (onlyEn.length) failures.push(`placeholder(s) ${onlyEn.join(", ")} in en but not ar: ${key}`);
  if (onlyAr.length) failures.push(`placeholder(s) ${onlyAr.join(", ")} in ar but not en: ${key}`);
}

// An untranslated value is a real defect (the user sees English in Arabic mode)
// but is often deliberate for brand names — report, do not fail, unless strict.
if (VERBOSE) {
  const same = [...en].filter(([k, v]) => ar.get(k) === v).map(([k]) => k);
  console.log(`identical en/ar values (${same.length}):`);
  for (const k of same) console.log("  =", k);
}

// UI primitives render in every language, so a hardcoded English accessible
// name there (sr-only text or a literal aria-label) is read aloud in English
// to Arabic users — the sheet/dialog "Close" and the toast's missing name
// shipped exactly that way. Primitives must go through t().
for (const file of sourceFiles(join(ROOT, "src/components/ui"))) {
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(/aria-label="([A-Za-z][^"]*)"|sr-only">([A-Za-z][^<]*)</g)) {
    failures.push(`hardcoded accessible name "${m[1] ?? m[2]}" in ${relative(ROOT, file)} — use t()`);
  }
}

console.log(`en keys: ${en.size}   ar keys: ${ar.size}   t() keys referenced: ${usedKeys.size}`);
if (failures.length) {
  console.error(`\naudit:i18n-parity — FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - every en key exists in ar with matching interpolation placeholders");
