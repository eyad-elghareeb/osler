#!/usr/bin/env node
/**
 * The two-device check: `npm run check:two-device`.
 *
 * The question it answers is the one a student asks after marking the same
 * document on a tablet and a laptop: did anything go missing? Everything here
 * runs the app's own merge over the record shapes the app writes, so a pass
 * means the code path that runs on the second device is the one that was
 * checked, not a model of it.
 *
 * It ends with the three steps for the real devices, because the automated
 * half cannot tell you whether the two of them actually reached each other.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/lib/osler/annotations.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.two-device.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const A = requireBundle("../out/.two-device.cjs");

const failures = [];
const check = (pass, label, detail = "") => {
  if (!pass) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};
const ids = (items) => A.liveAnnotations(items).map((item) => item.id).sort();
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(a === b, label, a === b ? "" : `expected ${b}, got ${a}`);
};

const SOURCE = { type: "pdf", path: "cardiology/chapter-1.pdf", title: "Cardiology chapter 1" };

/** One stroke, in the shape the reader writes: packed points on a 612x792 page. */
function stroke(id, n, at) {
  const samples = [];
  for (let i = 0; i < 30; i += 1) samples.push({ x: 100 + i * 4, y: 200 + n * 20 + Math.sin(i / 4) * 6, pressure: 0.6 });
  return {
    id: A.strokeRecordId(SOURCE.path, 0, id),
    kind: "ink",
    source: SOURCE,
    anchor: { kind: "ink", page: 0, widthPt: 612, heightPt: 792, points: A.encodeInkStroke(samples, { widthPt: 612, heightPt: 792 }) },
    color: "#1b1f24",
    createdAt: at,
    updatedAt: at,
    schema: 1,
  };
}

// ── 1. both devices mark the same page while apart ─────────────────────────
const onTablet = [stroke("s1", 0, 1000)];
const onLaptop = [stroke("s2", 1, 2000)];
const tabletAfterSync = A.mergeAnnotations(onTablet, onLaptop);
const laptopAfterSync = A.mergeAnnotations(onLaptop, onTablet);
eq(ids(tabletAfterSync), ids([...onTablet, ...onLaptop]), "a stroke drawn on the tablet reaches the laptop");
eq(ids(laptopAfterSync), ids([...onTablet, ...onLaptop]), "and a stroke drawn on the laptop reaches the tablet");
check(ids(tabletAfterSync).join() === ids(laptopAfterSync).join(), "both devices end up holding the same marks");

// ── 2. the same mark changed on both ───────────────────────────────────────
const noteEarlier = { ...stroke("s1", 0, 1000), note: "first thought", updatedAt: 3000 };
const noteLater = { ...stroke("s1", 0, 1000), note: "second thought", updatedAt: 4000 };
const merged = A.mergeAnnotations([noteEarlier], [noteLater]);
check(merged.length === 1, "a note edited on both devices is one mark, not two", `${merged.length} record(s)`);
check(merged[0].note === "second thought", "and the later edit is the one that survives", merged[0].note);

// ── 3. a delete on one device, an older copy on the other ──────────────────
const deleted = { ...stroke("s1", 0, 1000), deletedAt: 5000, updatedAt: 5000 };
const olderLive = { ...stroke("s1", 0, 1000), updatedAt: 1000 };
const afterDelete = A.mergeAnnotations([deleted], [olderLive]);
check(A.liveAnnotations(afterDelete).length === 0, "a mark deleted on one device is not brought back by the other");

// ── 4. order does not decide the outcome ───────────────────────────────────
const oneWay = A.mergeAnnotations([...onTablet, deleted], onLaptop);
const otherWay = A.mergeAnnotations(onLaptop, [...onTablet, deleted]);
check(ids(oneWay).join() === ids(otherWay).join(), "the order the two sides are merged in changes nothing");

// ── 5. a backup carries every live mark and comes back whole ───────────────
const backup = A.buildBackup(tabletAfterSync, 9000);
const readBack = A.parseBackup(JSON.stringify(backup));
check(readBack.items.length === tabletAfterSync.length, "a backup carries every mark", `${readBack.items.length} of ${tabletAfterSync.length}`);
check(ids(readBack.items).join() === ids(tabletAfterSync).join(), "and reading it back gives the same marks");

// ── verdict ────────────────────────────────────────────────────────────────
console.log("");
if (failures.length) {
  console.log(`two-device merge: ${failures.length} failure(s). Do not test on the devices until these are fixed.`);
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}

const bytes = A.totalBytes(tabletAfterSync);
console.log(`two-device merge: all checks passed. The merged set is ${tabletAfterSync.length} mark(s), ${bytes} bytes, which is the shape the sync document carries.`);
console.log("");
console.log("On the two devices, once both are signed in to the same account:");
console.log("  1. On the tablet, open the same PDF and draw one stroke on page 1.");
console.log("  2. Wait for the sync indicator to settle, then open the same PDF on the laptop.");
console.log("  3. The laptop shows the tablet's stroke; draw a second stroke there and go back to the tablet: both are on both.");
console.log("If either stroke is missing, open the marks list on both devices and compare the count before anything else.");
