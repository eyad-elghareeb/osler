#!/usr/bin/env node
/**
 * Dates follow the UI language, not the device - `npm run audit:date-locale`.
 *
 * `toLocaleDateString()` with no locale (or `undefined`) hands the format to the
 * browser, so an Arabic UI on an English phone prints "Nov 17" and an English UI
 * on an Arabic phone prints Arabic numerals. `dateLocale(lang)` from
 * src/lib/osler/i18n is the one way to format a date the user reads; see
 * docs/numerals.md for why the Arabic locale pins Latin digits.
 *
 * The helper itself is covered by test-date-locale. This audit covers the call
 * sites, because that is where the bug actually was: the helper existed and
 * several screens still bypassed it.
 *
 * PENDING is the honest backlog, not a rubber stamp: each entry is a file that
 * still formats dates with the device locale. Converting one means deleting its
 * line here, and the list must never grow - a new call site fails the build.
 */
import { readFileSync, readdirSync } from "node:fs";

/** Files that still hand a date to the device locale, and why they are left. */
const PENDING = new Map([
  // Admin surfaces not yet converted (next pass): each needs `lang` threaded to
  // the component that renders the timestamp.
  ["src/components/osler/admin/user-detail-view.tsx", "admin: 9 call sites, not yet converted"],
  ["src/components/osler/admin/content-editor.tsx", "admin: 5 call sites, not yet converted"],
  ["src/components/osler/admin/users-table.tsx", "admin: 2 call sites, not yet converted"],
  ["src/components/osler/admin/support-tickets-table.tsx", "admin: 2 call sites, not yet converted"],
  ["src/components/osler/admin/analytics/analytics-ai.tsx", "admin: 2 call sites, not yet converted"],
  ["src/components/osler/admin/review-queue.tsx", "admin: 1 call site, not yet converted"],
  ["src/components/osler/admin/notifications-admin.tsx", "admin: 1 call site, not yet converted"],
  ["src/components/osler/admin/email-admin.tsx", "admin: 1 call site, not yet converted"],
  ["src/components/osler/admin/audit-log-table.tsx", "admin: 1 call site, not yet converted"],
  ["src/components/osler/admin/content-studio/types.ts", "admin: shared helper, needs a lang param"],
]);

/** Not user-visible text: a data attribute, and the helper's own source. */
const EXEMPT = new Set([
  "src/lib/osler/i18n/index.ts",
  "src/components/ui/calendar.tsx",
]);

const PATTERN = /toLocale(?:Date|Time)?String\(\s*(?:undefined)?\s*[,)]/;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(path));
    else if (/\.(ts|tsx)$/.test(entry.name) && !path.includes("__tests__")) out.push(path);
  }
  return out;
}

const failures = [];
const stale = [];
for (const file of walk("src")) {
  if (EXEMPT.has(file)) continue;
  const text = readFileSync(file, "utf8");
  const hits = text.split("\n").filter((line) => PATTERN.test(line)).length;
  const pending = PENDING.get(file);
  if (hits > 0 && !pending) failures.push(`${file}: ${hits} date call(s) bypass dateLocale(lang)`);
  if (hits === 0 && pending) stale.push(`${file}: listed as pending but has no locale-less date call - drop it`);
}

if (stale.length) {
  // A stale entry would silently allow the file to regress back to device dates.
  for (const s of stale) failures.push(s);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} date-locale problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  console.error("Format user-facing dates with dateLocale(lang) from @/lib/osler/i18n.");
  process.exit(1);
}
console.log(`OK  - no unlocalized dates outside the ${PENDING.size} files still on the backlog`);
