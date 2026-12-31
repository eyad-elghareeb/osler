#!/usr/bin/env node
/**
 * Dashboard layout parsing: `npm run test:dashboard-layout`.
 *
 * The arrangement a student saves in Settings → Dashboard is one JSON value
 * on the account. The parse is where a new opt-in card could sneak onto a
 * dashboard the student already arranged, or a corrupt value could blank
 * the page — both invisible until a student opens the dashboard.
 */
const CLAIM = "runs: parseDashLayout over default, pre-extra, shown-extra, and corrupt stored layouts; dashboard settings rows keep focus at the ends and announce moves";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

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
  return { order: parsed.order, hidden: [...parsed.hidden].sort(), sizes: parsed.sizes };
};

/* ── nothing saved: defaults visible, extras opt-in ─────────────────── */
eq(layout(null), {
  order: ["stats", "streak", "insights", "quick", "recent", "due", "weak", "exams", "notes", "weekly"],
  hidden: ["due", "exams", "notes", "weak", "weekly"], sizes: {},
}, "no saved layout shows the five default sections only");

/* ── a layout saved before the extra cards existed ──────────────────── */
eq(layout(JSON.stringify({ order: ["quick", "stats", "streak", "insights", "recent"], hidden: ["insights"] })), {
  order: ["quick", "stats", "streak", "insights", "recent", "due", "weak", "exams", "notes", "weekly"],
  hidden: ["due", "exams", "insights", "notes", "weak", "weekly"], sizes: {},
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
  hidden: ["due", "exams", "notes", "stats", "weak", "weekly"], sizes: {},
}, "unknown and duplicate ids are dropped, missing defaults appended visible");
eq(layout(JSON.stringify({ order: "stats", hidden: "due" })), layout(null),
  "non-array order/hidden fall back to the default layout");

/* ── round trip ─────────────────────────────────────────────────────── */
const custom = { order: ["weekly", "stats", "due"], hidden: new Set(["stats"]), sizes: { weekly: "s", due: "m" } };
eq(layout(L.serializeDashLayout(custom)).sizes, { weekly: "s", due: "m" },
  "serialize/parse round-trips S/M sizes");
eq(layout(JSON.stringify({ order: ["stats"], hidden: [], sizes: { stats: "xl", nope: "s", quick: "l", "plugin:osler.x:card-a": "m" } })).sizes,
  { "plugin:osler.x:card-a": "m" }, "invalid sizes and ids are dropped, L is the implicit default");
eq(layout(L.serializeDashLayout(custom)).order.slice(0, 3), ["weekly", "stats", "due"],
  "serialize/parse round-trips the order");

/* ── settings rows: focus, announcement, honest toggle semantics ─────── */
const section = readFileSync("src/components/osler/settings/dashboard-section.tsx", "utf8");
if (/(?<!aria-)disabled=\{idx/.test(section)) failures.push("boundary move buttons must not use disabled (drops keyboard focus to body)");
if (!section.includes("aria-disabled")) failures.push("boundary move buttons need aria-disabled");
if (!section.includes('aria-live="polite"') || !section.includes("dash.movedSection")) failures.push("moves must announce the new position");
if (section.includes("aria-pressed")) failures.push("show/hide toggle must not carry aria-pressed beside its Hide/Show action label");
const cards = readFileSync("src/components/osler/dashboard-extra-cards.tsx", "utf8");
if (!cards.includes("dash.extra.examsDisabled")) failures.push("exams card must say when the exam engine is off, not claim no exams");

const dash = readFileSync("src/components/osler/dashboard.tsx", "utf8");
for (const needle of ["data-dash-editable", "osler-dashboard-edit", "osler-dash-wiggle", "dash.editDone", "dash.editAdd", "reorderSections", "setSectionSize"]) {
  if (!dash.includes(needle)) failures.push(`dashboard edit mode missing ${needle}`);
}
if (dash.includes("dash.resetLayout")) failures.push("edit mode must not offer reset (owner decision)");
const menu = readFileSync("src/components/osler/content-context-menu.tsx", "utf8");
if (!menu.includes("dash.editDashboard") || !menu.includes("data-dash-editable")) {
  failures.push("context menu must offer Edit this dashboard on the dashboard");
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} dashboard-layout problem(s):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`OK  - dashboard layout: defaults, opt-in extras, old layouts, corrupt values\n  ${CLAIM}`);
