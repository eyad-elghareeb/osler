/**
 * Jargon audit: storage/architecture terms leaking into admin-facing strings.
 *
 * An instance admin runs a medical study platform. They should not have to know
 * that content lives in object storage, that folders are "prefixes", that a
 * manifest is a thing, or that a draft is a JSON blob with a sibling `images/`
 * directory. Every one of those words in the UI is a support ticket waiting to
 * happen.
 *
 * Flags user-facing `t("…")` VALUES containing jargon. Deliberately NOT flagged:
 *   - the KEY name (keys are internal identifiers, never rendered);
 *   - anything in a comment, code identifier, or non-`t()` string;
 *   - `R2` and `manifest` where they appear inside a longer technical phrase a
 *     human would still not parse — those ARE flagged, on purpose.
 *
 * Every hit needs either a rewrite or an explicit allow-list entry with a
 * reason, so the decision is recorded rather than re-litigated each sweep.
 *
 * Usage: node scripts/audit-admin-jargon.mjs [--verbose]   (exit 1 on failure)
 */

import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EN = join(ROOT, "src/lib/osler/i18n/en.ts");
const VERBOSE = process.argv.includes("--verbose");

/**
 * Jargon, with the plain word that should replace it. Order matters only for
 * readability. Matched case-insensitively on word boundaries.
 */
const JARGON = [
  ["bucket", "the content library"],
  ["manifest", "the content index"],
  ["\\bprefix(es)?\\b", "folder"],
  ["R2", "the content store"],
  ["orphan(s|ed)?", "leftover"],
  ["staging", "not yet published"],
  ["keyspace", "storage area"],
  ["subtree", "folder"],
  ["payload", "data"],
  ["\\bETag\\b", "file version"],
  ["multipart", "chunked upload"],
  ["backfill", "import"],
  ["\\bregenerat(e|ing|ion)\\b", "rebuild"],
  ["\\bD1\\b", "the database"],
  ["\\bidempotent\\b", "safe to retry"],
  ["key base", "file location"],
];

/**
 * Legitimate uses, keyed by the exact English value. Each entry is a decision
 * someone made — remove one only if the value itself changes, and never to
 * silence a new finding.
 */
const ALLOW = new Map([
  // The Cloudflare limits panel exists to be read next to the Cloudflare
  // dashboard. "R2 Class A Operations" and "D1 Row Writes" are the exact labels
  // an instance owner is matching against their billing page; translating them
  // would make the panel useless for the one job it has.
  ["D1 Row Writes", "matches the Cloudflare dashboard label"],
  ["D1 Row Reads", "matches the Cloudflare dashboard label"],
  ["D1 Database Storage", "matches the Cloudflare dashboard label"],
  ["D1 Storage & Row Breakdown", "matches the Cloudflare dashboard label"],
  ["D1 Databases", "matches the Cloudflare dashboard label"],
  ["{count} D1 databases", "matches the Cloudflare dashboard label"],
  ["R2 Object Storage", "matches the Cloudflare dashboard label"],
  ["R2 Class A Ops", "matches the Cloudflare dashboard label"],
  ["R2 Class B Ops", "matches the Cloudflare dashboard label"],
  // Self-hosting setup. There is no way to say "add the CONTENT binding to
  // wrangler.toml" without naming R2 — that IS the instruction.
  [
    "Add an R2 bucket binding named CONTENT to your Worker and redeploy.",
    "self-hosting setup instruction; R2 is the name in wrangler.toml",
  ],
  [
    "This panel estimates usage from the local database. For real Workers/R2 numbers from Cloudflare:",
    "explains the panel's own limitation; the Cloudflare product names are the reference",
  ],
]);

const src = readFileSync(EN, "utf8");
const body = src.slice(src.indexOf("export const en"), src.lastIndexOf("} as const"));

const findings = [];
let checked = 0;

// Only the admin namespace, and only the human half of each key: the segment
// after the last dot is a label, but segments like `deleteFolderAffects` are
// identifiers. Jargon can legitimately appear in a key, never in the value.
const re = /"((?:admin\.)[A-Za-z0-9_.]+)"\s*:\s*("(?:[^"\\]|\\.)*"(?:\s*\+\s*"(?:[^"\\]|\\.)*")*)/g;
let m;
while ((m = re.exec(body))) {
  const [, key, rawValue] = m;
  const value = [...rawValue.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]).join("");
  if (!value.trim()) continue;
  checked += 1;
  if (ALLOW.has(value)) continue;
  for (const [pattern, replacement] of JARGON) {
    const rx = new RegExp(`\\b${pattern}\\b`, "i");
    if (rx.test(value)) findings.push({ key, value, pattern, replacement });
  }
}

console.log(`checked ${checked} admin strings against ${JARGON.length} jargon patterns`);
if (VERBOSE) for (const f of findings) console.log(`  ! ${f.key}\n      "${f.value}"  →  ${f.replacement}`);

if (findings.length) {
  console.error(`\naudit:admin-jargon — FAILED (${findings.length})\n`);
  const byKey = new Map();
  for (const f of findings) {
    if (!byKey.has(f.key)) byKey.set(f.key, { value: f.value, terms: [] });
    byKey.get(f.key).terms.push(f.replacement);
  }
  for (const [key, { value, terms }] of byKey) {
    console.error(`  ${key}\n      "${value}"\n      jargon: ${[...new Set(terms)].join(", ")}`);
  }
  process.exit(1);
}
console.log("OK  - no storage/architecture jargon in admin-facing strings");
