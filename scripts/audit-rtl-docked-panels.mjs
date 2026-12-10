#!/usr/bin/env node
/**
 * Docked side panels must follow the reading direction - `npm run audit:rtl-panels`.
 *
 * A docked panel is a `fixed` root pinned to one side of the viewport with its
 * divider on the inner edge. Written with physical utilities (`right-0
 * border-l`) it stays on the right in Arabic while its enter animation slides
 * from the left, so it crosses the screen on open and ends up covering the
 * content it was supposed to sit beside. That is the exact bug reported from
 * the lab-values panel on the published build.
 *
 * The fix is the pattern notes-panel.tsx already used: `end-0` for the dock and
 * `border-s` for the divider, plus a direction-aware slide offset. This audit
 * pins all three:
 *   A. no docked root uses a physical `right-0` / `left-0`;
 *   B. no slide-in offset is one physical direction for both languages;
 *   C. the three docked panels keep the logical dock and divider.
 *
 * Source-level on purpose: the repo has no DOM harness, and every assertion is
 * a line a reviewer can read.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = "src/components/osler";
const failures = [];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".tsx")) out.push(full);
  }
  return out;
}

const files = walk(ROOT);
const DOCKED = [
  "src/components/osler/notes-panel.tsx",
  "src/components/osler/lab-values.tsx",
  "src/components/osler/ai-assistant.tsx",
];

for (const file of files) {
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    const at = `${relative(".", file)}:${i + 1}`;
    // A. physical dock on a fixed root. A full-bleed `inset-0` overlay spans
    //    both sides already, so its leftover `left-0` is not a dock.
    const isOverlay = /\binset-0\b/.test(line);
    if (!isOverlay && /\bfixed\b/.test(line) && /(^|[\s"'`])(right-0|left-0)\b/.test(line) && !/rtl:/.test(line)) {
      failures.push(`${at} docks a fixed root with a physical side; use end-0 / start-0`);
    }
    // B. a slide offset that ignores direction
    if (/(initial|exit)=/.test(line) && /\bx:\s*-?\d/.test(line) && !/rtl\s*\?/.test(line)) {
      failures.push(`${at} slides with one physical x offset in both directions`);
    }
  });
}

// C. the panels themselves
for (const file of DOCKED) {
  const src = readFileSync(file, "utf8");
  if (!/fixed end-0/.test(src)) failures.push(`${file} must dock with \`fixed end-0\``);
  if (!/border-s\b/.test(src)) failures.push(`${file} must wear its divider with \`border-s\``);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} docked-panel direction problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ok: ${files.length} component files, no physical dock, all slide offsets direction-aware, ${DOCKED.length} docked panels pinned`);
