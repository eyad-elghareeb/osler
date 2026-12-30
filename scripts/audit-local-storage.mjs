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

/**
 * Baseline files whose calls must live INSIDE the blocking script string they
 * emit, not merely be counted. A count alone also passes when one of them moves
 * into module scope, where it runs after React has loaded and throws on a
 * blocked store - the exact failure the helper exists to prevent. The value
 * names the exported const that holds the script; the audit fails if that
 * literal cannot be located, because an unlocatable region must never read as a
 * pass. It is not a parser: it takes the first backtick after the assignment and
 * the next unescaped one, which is enough while the script contains no nested
 * template literal, and says so by failing loudly if it ever does.
 */
const WITHIN_SCRIPT = {
  "src/lib/osler/first-paint-card.ts": "FIRST_PAINT_CARD_SCRIPT",
};

function scriptRegion(source, name) {
  const assign = source.indexOf(`${name} = \``);
  if (assign === -1) return null;
  const open = source.indexOf("`", assign);
  if (open === -1) return null;
  const close = source.indexOf("`", open + 1);
  if (close === -1) return null;
  return [open, close];
}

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
for (const file of [...walk("src"), ...walk("plugins")]) {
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

for (const [file, name] of Object.entries(WITHIN_SCRIPT)) {
  const source = readFileSync(file, "utf8");
  const region = scriptRegion(source, name);
  if (!region) {
    failures.push(`${file}: cannot locate the ${name} template literal, so the in-script check cannot run`);
    continue;
  }
  for (const hit of source.matchAll(CALL)) {
    if (hit.index < region[0] || hit.index > region[1]) {
      failures.push(`${file} calls storage outside ${name} (offset ${hit.index}) - in that file the calls must be inside the blocking script, which is the only context that runs before React`);
    }
  }
}

if (failures.length) {
  console.error(`audit:local-storage - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
console.log(`OK  - no new direct localStorage calls (${total} left in ${Object.keys(counts).length} files, baseline ${Object.values(BASELINE).reduce((s, n) => s + n, 0)})`);
