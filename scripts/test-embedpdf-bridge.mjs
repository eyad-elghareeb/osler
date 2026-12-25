#!/usr/bin/env node
/**
 * The EmbedPDF annotation bridge: `npm run test:embedpdf-bridge`.
 *
 * Osler's records are canonical and the reader is a projection, so the two
 * directions must round-trip without inventing changes: a projected mark
 * written back untouched is a no-op (no updatedAt churn, no flattened ink),
 * a mark the student makes in the reader becomes a record, and a publisher
 * annotation already inside the PDF never becomes one.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

const CLAIM =
  "runs: EmbedPDF bridge round-trips Osler marks, ignores publisher annotations, leaves unrepresentable records alone";

runNpx([
  "esbuild",
  "src/lib/osler/embedpdf-bridge.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.embedpdf-bridge.cjs",
  "--log-level=error",
]);

const require = createRequire(import.meta.url);
const B = require("../out/.embedpdf-bridge.cjs");

let failures = 0;
const check = (pass, label) => {
  if (!pass) failures += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}`);
};

const source = { path: "cardio/ch3.pdf", title: "Cardio" };
const size = { widthPt: 612, heightPt: 792 };

const highlight = {
  id: "cardio/ch3.pdf#hl#2#hl-1",
  kind: "highlight",
  source: { type: "pdf", ...source },
  color: "#fef08a",
  note: "important",
  createdAt: 1,
  updatedAt: 2,
  schema: 1,
  anchor: { kind: "rects", page: 1, widthPt: 612, heightPt: 792, rects: [72, 100, 200, 12, 72, 114, 150, 12], quote: "heart failure" },
};
const ink = {
  id: "cardio/ch3.pdf#ink#2#sabc",
  kind: "ink",
  source: { type: "pdf", ...source },
  color: "#ef4444",
  createdAt: 1,
  updatedAt: 2,
  schema: 1,
  anchor: {
    kind: "ink",
    page: 1,
    widthPt: 612,
    heightPt: 792,
    strokes: [{ points: [10, 10, 50, 60, 90, 20], pressures: [0.2, 0.9, 0.4], tilts: [1, 1, 1], width: 0.005, color: "#ef4444", tool: "pen" }],
  },
};
const textbox = {
  id: "cardio/ch3.pdf#tb#1#t1",
  kind: "text",
  source: { type: "pdf", ...source },
  color: "#1f2329",
  createdAt: 1,
  updatedAt: 2,
  schema: 1,
  anchor: { kind: "textbox", page: 0, widthPt: 612, heightPt: 792, x: 80, y: 120, width: 180, size: 14, dir: "rtl", text: "ملحوظة" },
};

// Projection carries identity, note and quote.
const hlDraft = B.draftFromRecord(highlight);
check(hlDraft?.page === 1 && B.recordIdFromNm(hlDraft.draft.nm) === highlight.id, "highlight draft carries its record id");
check(hlDraft.draft.contents === "important" && hlDraft.draft.subject === "heart failure", "note and quote ride along");
check(hlDraft.draft.quadPoints.length === 2, "one quad per line box");

// Round-trip untouched is a no-op for every kind.
for (const record of [highlight, ink, textbox]) {
  const projected = B.draftFromRecord(record);
  const back = B.recordsFromAnnotation(projected.draft, projected.page, size, source, record);
  check(back?.length === 1 && back[0].id === record.id, `${record.kind} round-trips to its own id`);
  check(!B.recordChanged(back[0], record), `${record.kind} untouched write-back is a no-op`);
}

// A real edit is a change.
const moved = B.recordsFromAnnotation(
  { ...hlDraft.draft, quadPoints: hlDraft.draft.quadPoints.map((q) => Object.fromEntries(Object.entries(q).map(([k, p]) => [k, { x: p.x + 5, y: p.y }]))) },
  1, size, source, highlight,
);
check(B.recordChanged(moved[0], highlight), "a moved highlight is a change");

// Publisher annotations are not the student's marks.
check(B.recordsFromAnnotation({ subtype: "highlight", nm: null, quadPoints: hlDraft.draft.quadPoints }, 1, size, source) === null, "publisher highlight ignored");
check(B.recordsFromAnnotation({ subtype: "ink", nm: "someone-else", inkList: [[{ x: 1, y: 1 }, { x: 2, y: 2 }]] }, 0, size, source) === null, "foreign ink ignored");

// A mark made in the reader becomes a record under the source.
const fresh = B.recordsFromAnnotation(
  { subtype: "ink", nm: "osler-new:abc-123", color: "#2563eb", strokeWidth: 3, inkList: [[{ x: 1, y: 2 }, { x: 30, y: 40 }], [{ x: 5, y: 5 }, { x: 9, y: 9 }]] },
  2, size, source,
);
check(fresh.length === 2 && fresh[0].id.startsWith("cardio/ch3.pdf#ink#3#"), "reader ink splits one record per stroke");
check(fresh[0].anchor.strokes[0].pressures.every((p) => p === 0.5), "reader ink is flat-pressure");

// Unrepresentable records are left alone.
check(B.draftFromRecord({ ...ink, anchor: { ...ink.anchor, blobKey: "k", strokes: [] } }) === null, "blob ink is not projected");
check(B.draftFromRecord({ ...highlight, anchor: { kind: "text", quote: "q", start: 0, end: 1 } }) === null, "article anchor is not projected");
check(B.draftFromRecord({ ...highlight, deletedAt: 5 }) === null, "tombstone is not projected");

console.log(`  ${CLAIM}`);
if (failures) {
  console.error(`test-embedpdf-bridge: ${failures} failure(s)`);
  process.exit(1);
}
console.log("test-embedpdf-bridge: all checks passed");
