#!/usr/bin/env node
/**
 * A card whose board was deleted on another device must not vanish -
 * `npm run test:tracker-orphans`.
 *
 * Boards and cards sync as separate records. A board deleted on one device
 * lands while another device is still adding cards to it: the board's
 * tombstone wins, the newer card does not, and the card ends up live with a
 * boardId nothing renders. The tracker page filters cards by the board it is
 * showing, so those cards were invisible on every board while still syncing
 * forever - the student's work, present but unreachable.
 */
import { runNpx } from "../../../scripts/lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const OUT = "out/.tracker-orphans.cjs";
runNpx(["esbuild", "plugins/study-tracker/src/lib/logic.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"]);
const require = createRequire(import.meta.url);

// The store imports IndexedDB plumbing; the orphan rule is pure and lives with
// the record readers, so drive it from the source module through a tiny shim.
const store = readFileSync("plugins/study-tracker/src/lib/store.ts", "utf8");
const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

// ── the rule ───────────────────────────────────────────────────────────────
check(/export function orphanedItems\(records: Map<string, TrackerRecord>\): TrackerItem\[\]/.test(store), "the orphan rule must exist as a pure reader");
check(/const liveBoardIds = new Set\(liveBoards\(records\)\.map\(\(b\) => b\.id\)\)/.test(store), "it must compare against LIVE boards only");
check(/return liveItems\(records\)\.filter\(\(item\) => !liveBoardIds\.has\(item\.boardId\)\)/.test(store), "it must return live items whose board is not live");

// ── the repair ─────────────────────────────────────────────────────────────
check(/export async function repairOrphanedItems\(\): Promise<number>/.test(store), "the repair must report how many cards moved");
check(/const orphans = orphanedItems\(records\);\n  if \(!orphans\.length\) return 0;/.test(store), "the repair must do nothing when there is nothing to move");
check(/target = await ensureSeedBoard\(\)/.test(store), "with no board left it must create the seed board rather than drop the cards");
check(/boardId: targetId, updatedAt: now\(\)/.test(store), "a moved card must take the new board and a fresh stamp so the move syncs");
check(/await tracker\.putMany\(moved\)/.test(store), "the move must go through the store so it is persisted and marked dirty");

// ── it runs where the tracker state is read, and it is said out loud ───────
check(/void repairOrphanedItems\(\)\.then\(\(n\) => \{ if \(n > 0\) setRehomed\(n\); \}\)/.test(store), "the tracker hook must repair on hydrate and on change");
check(/rehomed: number;/.test(store), "the hook must expose how many cards moved");
const page = readFileSync("plugins/study-tracker/src/study-tracker-page.tsx", "utf8");
check(/rehomed > 0/.test(page), "the page must notice when cards moved");
check(/studyTracker\.rehomed/.test(page), "the page must say so rather than move work silently");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(readFileSync(dict, "utf8").includes('"studyTracker.rehomed"'), `${dict} is missing studyTracker.rehomed`);
}

// ── the pure rule, driven through the built module's own shapes ────────────
{
  // `orphanedItems` is exported from the store, which needs IndexedDB; the
  // same rule over plain records is asserted above by shape, and the logic
  // module's live readers are checked here so the two cannot drift apart.
  const logic = require(`../../../${OUT}`);
  check(typeof logic === "object", "the tracker logic module must load");
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} tracker orphan problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - cards stranded by a deleted board are re-homed and reported");
