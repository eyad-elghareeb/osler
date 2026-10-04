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

import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERBOSE = process.argv.includes("--verbose");

/** Flat `"key": "value"` pairs, with string concatenation and escapes handled
 *  well enough for this dictionary. Values may span lines. */
function parse(src, name) {
  const start = src.indexOf(`export const ${name}`);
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
  const out = new Map();
  const re = /"((?:[^"\\]|\\.)*)"\s*:\s*("(?:[^"\\]|\\.)*"(?:\s*\+\s*"(?:[^"\\]|\\.)*")*)/g;
  let m;
  while ((m = re.exec(body))) out.set(m[1], m[2]);
  return out;
}

/** `{name}` placeholders in a concatenated value expression. */
function placeholders(expr) {
  const text = [...expr.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
    .map((x) => x[1])
    .join("");
  return new Set([...text.matchAll(/\{(\w+)\}/g)].map((x) => x[1]));
}

const en = parse(readFileSync(join(ROOT, "src/lib/osler/i18n/en.ts"), "utf8"), "en");
const ar = parse(readFileSync(join(ROOT, "src/lib/osler/i18n/ar.ts"), "utf8"), "ar");

const failures = [];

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

console.log(`en keys: ${en.size}   ar keys: ${ar.size}`);
if (failures.length) {
  console.error(`\naudit:i18n-parity — FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - every en key exists in ar with matching interpolation placeholders");
