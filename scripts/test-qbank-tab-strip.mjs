#!/usr/bin/env node
/**
 * The Q-Bank hub tab strip: `npm run test:qbank-tab-strip`.
 *
 * The strip has three base tabs and up to two conditional ones (Review when a
 * weighted file exists, Exams when the engine is on). At the narrowest phones
 * five of them run a few pixels past the container, and without a guard the bar
 * wraps a label onto a second line - which changes its height and breaks the
 * scroll-away reserve underneath it. The failure is a layout one that no unit
 * test would see, so the guard is asserted at the source: the strip must carry
 * `min-w-0`, `whitespace-nowrap` and the app's own `osler-scroll-x` (logical
 * overflow, so an RTL bar scrolls from the right).
 *
 * This is a backstop, not a parser: it reads the one element that renders the
 * strip, by its walkthrough hook, and fails if any of the three classes is gone.
 */
import fs from "node:fs";
import { stripComments } from "./lib/code-text.mjs";

const SRC = "src/components/osler/qbank/home-view.tsx";
// Comments blanked: a rule commented out during a refactor must not keep
// satisfying this check. See scripts/lib/code-text.mjs.
const src = stripComments(fs.readFileSync(SRC, "utf8"));

// The strip is the <nav> that carries the walkthrough hook.
const navRe = /<nav\b[^>]*data-walkthrough="qbank-tabs"[^>]*>/s;
const nav = src.match(navRe)?.[0] ?? null;
if (!nav) {
  console.log(`  FAIL ${SRC}: no <nav data-walkthrough="qbank-tabs"> — if the strip moved, update this check`);
  process.exit(1);
}

const missing = ["min-w-0", "whitespace-nowrap", "osler-scroll-x"].filter((c) => !new RegExp(`\\b${c}\\b`).test(nav));
if (missing.length) {
  console.log(`  FAIL ${SRC}: the tab strip is missing ${missing.join(", ")} — five tabs would wrap instead of scrolling`);
  process.exit(1);
}

// The conditional tabs are what make five possible: if either stops being
// conditional, the strip is fixed-width and the guard is unnecessary rather
// than wrong, so this only warns.
for (const gate of ["showsReviewTab", "examsEnabled"]) {
  if (!src.includes(gate)) console.log(`  note: ${gate} is no longer a condition on the strip; recheck whether five tabs can still happen`);
}

// ── The fallback rule, executed rather than read ────────────────────────
// A cold deep link to ?tab=review must not paint Content while the gate's
// manifest read is still in flight. That case is three-valued, so it is tested
// by running the rule instead of grepping for it: a future edit that folds
// `pending` back into `disabled` fails here by name.
const { createRequire } = await import("node:module");
const path = await import("node:path");
const fsx = (await import("node:fs")).default;
const require2 = createRequire(import.meta.url);
let tabsMod = null;
try {
  const esbuild = (await import("esbuild")).default;
  fsx.mkdirSync("out", { recursive: true });
  await esbuild.build({
    entryPoints: ["src/lib/osler/qbank-tabs.ts"],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: "out/.qbank-tabs.cjs",
    logLevel: "silent",
  });
  tabsMod = require2(path.resolve("out/.qbank-tabs.cjs"));
} catch (e) {
  console.log("  FAIL qbank-tabs module missing or unbuildable:", String(e.message).split("\n")[0]);
  process.exit(1);
}
const { resolveHomeTab, showsReviewTab } = tabsMod;
const cases = [
  // requested, examsEnabled, reviewGate, expected tab, expected review tab shown
  ["review", false, "enabled", "review", true],
  ["review", false, "pending", "review", true],   // the cold deep link: keep it
  ["review", false, "disabled", "content", false], // a real "no" still falls back
  ["content", false, "pending", "content", false], // no flicker in the common case
  ["content", false, "enabled", "content", true],
  ["exams", false, "enabled", "content", true],
  ["exams", true, "enabled", "exams", true],
  ["tracker", false, "pending", "tracker", false],
];
const bad = [];
for (const [requested, examsEnabled, reviewGate, wantTab, wantShown] of cases) {
  const gotTab = resolveHomeTab(requested, { examsEnabled, reviewGate });
  const gotShown = showsReviewTab(requested, reviewGate);
  if (gotTab !== wantTab) bad.push(`${requested}/exams=${examsEnabled}/gate=${reviewGate} → tab ${gotTab}, wanted ${wantTab}`);
  if (gotShown !== wantShown) bad.push(`${requested}/gate=${reviewGate} → review tab ${gotShown ? "shown" : "hidden"}, wanted ${wantShown ? "shown" : "hidden"}`);
}
if (bad.length) {
  console.log(`  FAIL the tab fallback rule is wrong:\n    ${bad.join("\n    ")}`);
  process.exit(1);
}

console.log("  ok tab strip: min-w-0 + whitespace-nowrap + osler-scroll-x on the nav, and the pending gate keeps the requested tab");
