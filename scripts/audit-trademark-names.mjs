#!/usr/bin/env node
/**
 * Trademark-name guard - `npm run audit:trademarks`.
 *
 * Osler's classic exam-style runner is called UrWorld, and no third-party
 * question-bank brand name (AMBOSS / UWorld) may appear anywhere in the
 * repository: not in UI copy, identifiers, i18n keys, CSS classes, file
 * names, docs, comments, tests, demo content, or binary asset metadata.
 * Legitimate integration names (Anki, Cloudflare, GitHub, Google, Gemini,
 * Telegram, Excalidraw, ...) stay nominative and are not banned here; NBME
 * is kept by explicit product decision and is also not banned here.
 *
 * The ONLY exceptions are the persisted-value migrations: a student who
 * chose the skin before the rename has the old value / old localStorage
 * keys saved, so exactly those literals must be readable once to migrate
 * the preference to UrWorld, or named once to purge the saved keys when
 * the plugin is uninstalled. Each such line is marked with (or directly
 * preceded by) `trademark-audit: legacy-migration`. This script itself is
 * exempt because it has to name what it bans. Do not add other exceptions:
 * rename the thing instead.
 *
 * It also pins the demo-content warning to exactly one place in the root
 * README showcase (not repeated per screenshot), with the Arabic README
 * carrying the same single warning in Arabic.
 *
 * CLAIM: source: every tracked file's name and bytes (text and binary)
 * scanned for the banned brand names, plus the README demo warnings.
 */
const CLAIM =
  "source: every tracked file's name and bytes scanned for banned third-party question-bank brand names, plus the single README demo warning";
void CLAIM;

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const BANNED = /amboss|uworld/i;
const SELF = "scripts/audit-trademark-names.mjs";
const MARKER = "trademark-audit: legacy-migration";

let files;
try {
  files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
} catch {
  console.error("audit:trademarks - git ls-files failed; run inside the repo");
  process.exit(1);
}

const hits = [];
let legacyAllowed = 0;
for (const file of files) {
  if (file === SELF) continue;
  if (BANNED.test(file)) hits.push(`${file}  - banned name in file name`);
  let data;
  try {
    data = readFileSync(file);
  } catch {
    continue; // deleted in the working tree but not yet staged
  }
  const text = data.toString("latin1");
  if (!BANNED.test(text)) continue;
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (!BANNED.test(line)) return;
    const marked = line.includes(MARKER) || (lines[i - 1] ?? "").includes(MARKER);
    if (marked) {
      legacyAllowed += (line.match(/amboss|uworld/gi) ?? []).length;
      return;
    }
    hits.push(`${file}:${i + 1}  ${line.trim().slice(0, 120)}`);
  });
}

// The migration the exceptions exist for must actually be wired.
const storage = readFileSync("src/lib/osler/storage.ts", "utf8");
if (!storage.includes("export function normalizeQuizInterfaceMode")) {
  hits.push("src/lib/osler/storage.ts  - normalizeQuizInterfaceMode migration is missing");
}
if (!storage.includes('export type QuizInterfaceMode = "osler" | "urworld" | "nbme";')) {
  hits.push('src/lib/osler/storage.ts  - QuizInterfaceMode must be "osler" | "urworld" | "nbme"');
}
for (const lang of ["en", "ar"]) {
  const dict = readFileSync(`src/lib/osler/i18n/${lang}.ts`, "utf8");
  if (!dict.includes('"qbank.settings.interfaceMode.urworld": "UrWorld"')) {
    hits.push(`src/lib/osler/i18n/${lang}.ts  - UrWorld label missing or not exactly "UrWorld"`);
  }
}

// One demo warning in the showcase, not one per screenshot.
const readme = readFileSync("README.md", "utf8");
const warnings = readme.match(/Demo content warning/g) ?? [];
if (warnings.length !== 1) {
  hits.push(`README.md  - expected exactly one "Demo content warning", found ${warnings.length}`);
}
const readmeAr = readFileSync("docs/README-ar.md", "utf8");
const warningsAr = readmeAr.match(/تحذير المحتوى التجريبي/g) ?? [];
if (warningsAr.length !== 1) {
  hits.push(`docs/README-ar.md  - expected exactly one Arabic demo warning, found ${warningsAr.length}`);
}

if (hits.length) {
  console.error("audit:trademarks - FAILED");
  for (const hit of hits.slice(0, 60)) console.error(`  ${hit}`);
  console.error(
    "\n  Rename it to UrWorld (the Osler runner) or describe it generically.\n" +
      "  The only allowed literals are marked legacy-migration reads of a\n" +
      "  pre-rename saved preference.",
  );
  process.exit(1);
}
console.log(
  `audit:trademarks - clean (${files.length} tracked files scanned, ` +
    `${legacyAllowed} marked legacy-migration literal(s) allowed)`,
);
