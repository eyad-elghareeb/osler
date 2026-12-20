#!/usr/bin/env node
/**
 * Direct `localStorage` use, kept from growing - `npm run audit:local-storage`.
 *
 * Storage access throws in more contexts than it looks: Safari's "Block All
 * Cookies" makes `getItem` raise a SecurityError, a full quota makes `setItem`
 * throw, and a partitioned embed can lose it entirely. A bare read in a
 * `useState` initializer takes the page down instead of rendering defaults; a
 * bare write in a handler throws with nothing on screen to say why the setting
 * did not stick. `src/lib/osler/local.ts` is the one place that may touch
 * either store.
 *
 * The baseline below is the debt, not an approval: it records what still calls
 * storage directly so this cannot grow while the files are migrated one at a
 * time. Lower a number when a file stops calling storage; never raise one.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ALLOWED = new Set(["src/lib/osler/local.ts"]);

/**
 * The only files allowed to call storage directly. Each one emits a blocking
 * `<script>` string that has to run before any module loads (the language and
 * theme have to be right on the first paint, and the boot gate has to exist
 * before React does), so they cannot import the helper. The number is pinned
 * so a new call in one of them still fails.
 */
const BASELINE = {
  "src/app/layout.tsx": 3,
  "src/components/osler/theme-provider.tsx": 1,
  "src/lib/osler/i18n/index.ts": 1,
  "src/lib/osler/first-paint-card.ts": 4,
};

const CALL = /(?:local|session)Storage\.(?:get|set|remove)Item/g;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "__tests__") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(path);
  }
  return out;
}

const failures = [];
const counts = {};
for (const file of walk("src")) {
  if (ALLOWED.has(file)) continue;
  const hits = readFileSync(file, "utf8").match(CALL);
  if (hits) counts[file] = hits.length;
}

for (const [file, count] of Object.entries(counts)) {
  const allowed = BASELINE[file];
  if (allowed === undefined) {
    failures.push(`${file} calls localStorage directly (${count}) - use readLocal/writeLocal/removeLocal from src/lib/osler/local.ts`);
  } else if (count > allowed) {
    failures.push(`${file} grew from ${allowed} to ${count} direct localStorage calls - use src/lib/osler/local.ts instead of adding more`);
  }
}
for (const [file, allowed] of Object.entries(BASELINE)) {
  if (counts[file] === undefined) {
    failures.push(`${file} no longer calls localStorage - drop it from the baseline so the count keeps falling`);
  }
}

if (failures.length) {
  console.error(`audit:local-storage - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
console.log(`OK  - no new direct localStorage calls (${total} left in ${Object.keys(counts).length} files, baseline ${Object.values(BASELINE).reduce((s, n) => s + n, 0)})`);
