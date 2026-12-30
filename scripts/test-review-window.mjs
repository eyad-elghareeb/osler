#!/usr/bin/env node
/**
 * The review list's render window: `npm run test:review-window`.
 *
 * Eyad's report: with 1400+ questions the Review tab was slow because every
 * row mounted at once. The list now renders in chunks as the student scrolls
 * (IntersectionObserver sentinel + a Show-more button for keyboard/screen
 * reader users), and the chunk arithmetic lives in `review-window.ts` so it
 * can be pinned without a browser: the first chunk is bounded no matter how
 * large the list is, growing never overshoots, the keyboard cursor is always
 * inside the rendered window (End included), collapsed groups consume no
 * window, and group slicing keeps flat indexes contiguous so the cursor,
 * the position readout and the row numbers cannot drift apart.
 */
const CLAIM = "runs: the review-window chunk arithmetic and group slicing over synthetic groups, and reads review-tab.tsx and the en/ar dictionaries as written";

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
fs.mkdirSync("out", { recursive: true });
let mod = null;
try {
  await esbuild.build({
    entryPoints: ["src/lib/osler/review-window.ts"],
    bundle: true,
    format: "cjs",
    platform: "node",
    outdir: "out/.review-window",
    logLevel: "silent",
  });
  mod = require(path.resolve("out/.review-window/review-window.js"));
} catch (e) {
  console.log("  FAIL review-window module missing or unbuildable:", String(e.message).split("\n")[0]);
}
if (!mod) process.exit(1);

const { REVIEW_CHUNK, initialVisible, growVisible, visibleForCursor, windowGroups } = mod;

let failures = 0;
const check = (name, condition, detail) => {
  if (condition) console.log(`  ok   ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? " :: " + detail : ""}`);
  }
};

/* ── chunk arithmetic ──────────────────────────────────────────────────── */

check("chunk is a sane page of rows", REVIEW_CHUNK >= 30 && REVIEW_CHUNK <= 120, String(REVIEW_CHUNK));
check("1400 questions mount one chunk first", initialVisible(1400) === REVIEW_CHUNK, String(initialVisible(1400)));
check("a short list mounts whole", initialVisible(12) === 12);
check("an empty list mounts nothing", initialVisible(0) === 0);
check("growing adds one chunk", growVisible(REVIEW_CHUNK, 1400) === REVIEW_CHUNK * 2);
check("growing never overshoots the total", growVisible(1400 - 5, 1400) === 1400);
check("growing a complete list is a no-op", growVisible(1400, 1400) === 1400);

/* ── the keyboard cursor is always rendered ────────────────────────────── */

check(
  "cursor inside the window does not grow it",
  visibleForCursor(10, REVIEW_CHUNK, 1400) === REVIEW_CHUNK,
);
check(
  "stepping past the window grows it past the cursor",
  visibleForCursor(REVIEW_CHUNK, REVIEW_CHUNK, 1400) > REVIEW_CHUNK,
);
check(
  "End renders through the last row",
  visibleForCursor(1399, REVIEW_CHUNK, 1400) === 1400,
);
check(
  "cursor growth never shrinks a window the student already scrolled open",
  visibleForCursor(0, 900, 1400) === 900,
);

/* ── group slicing ─────────────────────────────────────────────────────── */

const rows = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}`);
const groups = [
  { key: "wrong", rows: rows(10, "w") },
  { key: "weightedFile", rows: rows(100, "f") },
  { key: "unseen", rows: rows(50, "u") },
];

const first = windowGroups(groups, new Set(), REVIEW_CHUNK);
check("first window shows exactly one chunk", first.shown === REVIEW_CHUNK, String(first.shown));
check("remaining counts the unrendered rows", first.remaining === 160 - REVIEW_CHUNK);
check(
  "groups past the window render no rows but keep their header slot",
  first.groups.length === 3 && first.groups[2].rows.length === 0,
);
check(
  "flat indexes start where the previous group stopped",
  first.groups[0].start === 0 && first.groups[1].start === 10 && first.groups[2].start === 110,
);
check(
  "sliced rows are the head of each group, in order",
  first.groups[0].rows.join() === rows(10, "w").join() &&
    first.groups[1].rows[0] === "f0" &&
    first.groups[1].rows.length === REVIEW_CHUNK - 10,
);

const collapsed = windowGroups(groups, new Set(["weightedFile"]), REVIEW_CHUNK);
check(
  "a collapsed group consumes no window and no flat indexes",
  collapsed.groups[1].rows.length === 0 &&
    collapsed.groups[1].start === 10 &&
    collapsed.groups[2].start === 10 &&
    collapsed.shown === REVIEW_CHUNK,
  JSON.stringify(collapsed.groups.map((g) => [g.key, g.start, g.rows.length])),
);
check(
  "remaining excludes collapsed rows (they are hidden, not unrendered)",
  collapsed.remaining === 60 - REVIEW_CHUNK,
  String(collapsed.remaining),
);

const all = windowGroups(groups, new Set(), 10_000);
check("an oversized window renders everything", all.shown === 160 && all.remaining === 0);

/* ── the component actually uses the window ────────────────────────────── */

const tab = fs.readFileSync("src/components/osler/qbank/review-tab.tsx", "utf8");
check("review tab windows its groups", tab.includes("windowGroups("));
check("scrolling grows the window (IntersectionObserver sentinel)", tab.includes("IntersectionObserver"));
check("rows skip offscreen layout (content-visibility)", tab.includes("content-visibility:auto"));
check("rows are memoized so a cursor move re-renders two rows, not 1400", /React\.memo|memo\(/.test(tab));
// Dynamic-load flicker: growing the window (sentinel scroll / Show more)
// must not scroll back to wherever the cursor was left. Only a cursor
// move records a pending scroll, and mounting the row spends it once —
// that pending path is also what lets End land past the window.
check(
  "chunk growth alone never scrolls back to the cursor",
  /cursor !== lastCursor\.current/.test(tab) && tab.includes("pendingScroll.current = flat[cursor]?.key"),
);
check(
  "a pending cursor scroll is spent exactly once, when its row mounts",
  /pendingScroll\.current = null;\s*\n\s*node\.scrollIntoView/.test(tab),
);
check(
  "display text is derived per rendered row, not for every question upfront",
  !/rows: ReviewRow\[\] = ranked\.map/.test(tab) || !tab.includes("explanation: cramPlainText"),
);

for (const lang of ["en", "ar"]) {
  const dict = fs.readFileSync(`src/lib/osler/i18n/${lang}.ts`, "utf8");
  check(`${lang} has the show-more string`, dict.includes('"review.showMore"'));
  check(`${lang} has the showing-count string`, dict.includes('"review.showing"'));
}

if (failures) {
  console.log(`\n${failures} review-window check(s) failed`);
  process.exit(1);
}
console.log(`\nreview window ok — ${CLAIM}`);
