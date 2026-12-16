#!/usr/bin/env node
/**
 * Direct `localStorage` use, kept from growing - `npm run audit:local-storage`.
 *
 * Storage access throws in more contexts than it looks: Safari's "Block All
 * Cookies" makes `getItem` raise a SecurityError, a full quota makes `setItem`
 * throw, and a partitioned embed can lose it entirely. A bare read in a
 * `useState` initializer takes the page down instead of rendering defaults; a
 * bare write in a handler throws with nothing on screen to say why the setting
 * did not stick. `src/lib/osler/local.ts` is the one place that may touch it.
 *
 * The baseline below is the debt, not an approval: it records what still calls
 * storage directly so this cannot grow while the files are migrated one at a
 * time. Lower a number when a file stops calling storage; never raise one.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ALLOWED = new Set(["src/lib/osler/local.ts"]);

/** Files still calling storage directly, with how many calls each has. */
const BASELINE = {
  "src/app/layout.tsx": 3,
  "src/components/osler/admin/admin-api.ts": 4,
  "src/components/osler/admin/admin-settings-context.tsx": 4,
  "src/components/osler/admin/analytics/analytics-cloudflare-limits.tsx": 2,
  "src/components/osler/admin/content-editor.tsx": 1,
  "src/components/osler/admin/content-studio/content-studio.tsx": 8,
  "src/components/osler/ai-assistant.tsx": 12,
  "src/components/osler/calculator.tsx": 3,
  "src/components/osler/global-search-panel.tsx": 3,
  "src/components/osler/lab-values.tsx": 4,
  "src/components/osler/onboarding/ai-step.tsx": 2,
  "src/components/osler/onboarding/onboarding-wizard.tsx": 3,
  "src/components/osler/osce-studio.tsx": 11,
  "src/components/osler/osce/gemini.ts": 3,
  "src/components/osler/profile.tsx": 3,
  "src/components/osler/qbank/uworld/uworld-view.tsx": 2,
  "src/components/osler/serwist-provider.tsx": 1,
  "src/components/osler/settings/ai-section.tsx": 4,
  "src/components/osler/theme-provider.tsx": 5,
  "src/components/osler/walkthrough/spotlight-walkthrough.tsx": 3,
  "src/hooks/use-resizable-sidebar.tsx": 2,
  "src/lib/osler/analytics.ts": 4,
  "src/lib/osler/article-bookmarks.ts": 2,
  "src/lib/osler/cards/drafts.ts": 2,
  "src/lib/osler/cloud.ts": 12,
  "src/lib/osler/cloud/session-store.ts": 10,
  "src/lib/osler/config.ts": 6,
  "src/lib/osler/content-version.ts": 2,
  "src/lib/osler/experimental.ts": 4,
  "src/lib/osler/guest-credential.ts": 3,
  "src/lib/osler/guest-presence.ts": 2,
  "src/lib/osler/i18n/index.ts": 5,
  "src/lib/osler/labs.ts": 3,
  "src/lib/osler/native/haptics.ts": 2,
  "src/lib/osler/notifications.ts": 2,
  "src/lib/osler/question-stats.ts": 2,
  "src/lib/osler/reader-display.ts": 2,
  "src/lib/osler/session-context.tsx": 8,
  "src/lib/osler/shortcuts.ts": 4,
  "src/lib/osler/storage.ts": 15,
  "src/lib/osler/sync/p2p-pairing.ts": 3,
  "src/lib/osler/sync/sync-helpers.ts": 1,
  "src/lib/osler/tracker/logic.ts": 1
};

const CALL = /localStorage\.(?:get|set|remove)Item/g;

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
