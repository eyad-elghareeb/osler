#!/usr/bin/env node
/**
 * Dashboard layout parsing: `npm run test:dashboard-layout`.
 *
 * The arrangement a student saves in Settings → Dashboard is one JSON value
 * on the account. The parse is where a new opt-in card could sneak onto a
 * dashboard the student already arranged, or a corrupt value could blank
 * the page — both invisible until a student opens the dashboard.
 */
const CLAIM = "runs: parseDashLayout over default, pre-extra, shown-extra, and corrupt stored layouts";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.dashboard-layout.cjs";
runNpx(
  ["esbuild", "src/lib/osler/dashboard-layout.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);

const L = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const layout = (raw) => {
  const parsed = L.parseDashLayout(raw);
  return { order: parsed.order, hidden: [...parsed.hidden].sort() };
};

/* ── nothing saved: defaults visible, extras opt-in ─────────────────── */
eq(layout(null), {
  order: ["stats", "streak", "insights", "quick", "recent", "due", "weak", "exams", "notes", "weekly"],
  hidden: ["due", "exams", "notes", "weak", "weekly"],
}, "no saved layout shows the five default sections only");

/* ── a layout saved before the extra cards existed ──────────────────── */
eq(layout(JSON.stringify({ order: ["quick", "stats", "streak", "insights", "recent"], hidden: ["insights"] })), {
  order: ["quick", "stats", "streak", "insights", "recent", "due", "weak", "exams", "notes", "weekly"],
  hidden: ["due", "exams", "insights", "notes", "weak", "weekly"],
}, "old layout keeps its order/hidden and the new cards stay hidden");

/* ── an extra card the student turned on stays on ───────────────────── */
eq(layout(JSON.stringify({ order: ["due", "stats"], hidden: [] })).hidden.includes("due"), false,
  "a shown extra card is not re-hidden");
eq(layout(JSON.stringify({ order: ["due", "stats"], hidden: [] })).order.slice(0, 2), ["due", "stats"],
  "saved order is respected");

/* ── corrupt and hostile values ─────────────────────────────────────── */
eq(layout("not json"), layout(null), "corrupt JSON falls back to the default layout");
eq(layout(JSON.stringify({ order: ["stats", "stats", "nope", 42], hidden: ["nope", "stats"] })), {
  order: ["stats", "streak", "insights", "quick", "recent", "due", "weak", "exams", "notes", "weekly"],
  hidden: ["due", "exams", "notes", "stats", "weak", "weekly"],
}, "unknown and duplicate ids are dropped, missing defaults appended visible");
eq(layout(JSON.stringify({ order: "stats", hidden: "due" })), layout(null),
  "non-array order/hidden fall back to the default layout");

/* ── round trip ─────────────────────────────────────────────────────── */
const custom = { order: ["weekly", "stats", "due"], hidden: new Set(["stats"]) };
eq(layout(L.serializeDashLayout(custom)).order.slice(0, 3), ["weekly", "stats", "due"],
  "serialize/parse round-trips the order");

if (failures.length) {
  console.error(`FAIL - ${failures.length} dashboard-layout problem(s):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`OK  - dashboard layout: defaults, opt-in extras, old layouts, corrupt values\n  ${CLAIM}`);
