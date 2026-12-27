#!/usr/bin/env node
/**
 * Cohort membership normalisation: `npm run test:cohort-memberships`.
 *
 * QC round (2026-12-25) drove the student switcher against corrupt
 * `/v1/me/cohorts` answers in a real browser: an `activeCohortId` naming
 * a cohort the student no longer belongs to rendered a blank dropdown,
 * duplicated rows duplicated the trigger label (and React keys), and a
 * label-less row showed only "· primary". `normalizeMyCohorts` is the
 * seam that keeps all three from reaching the chrome; this pins it. It
 * also pins the switcher's home in the profile menu, not the top bar.
 *
 * CLAIM: runs: normalizeMyCohorts from src/lib/osler/cohort-memberships.ts, executed on the corrupt answers below, and the profile-menu placement as source facts.
 */
const CLAIM = "runs: normalizeMyCohorts from src/lib/osler/cohort-memberships.ts, executed on the corrupt answers below";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const OUT = "out/.cohort-memberships.cjs";
runNpx([
  "esbuild", "src/lib/osler/cohort-memberships.ts", "--bundle", "--platform=node",
  "--format=cjs", `--outfile=${OUT}`, "--alias:@=./src", "--log-level=error",
]);
const { normalizeMyCohorts } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};

const row = (cohortId, extra = {}) => ({
  cohortId, label: cohortId, kind: "batch", role: "student",
  isPrimary: false, semesterId: null, status: "active", semesters: [], ...extra,
});

// A clean answer passes through untouched.
eq(
  normalizeMyCohorts({ memberships: [row("batch-61", { isPrimary: true }), row("mrcp", { kind: "group" })], activeCohortId: "mrcp" }),
  { memberships: [row("batch-61", { isPrimary: true }), row("mrcp", { kind: "group" })], activeCohortId: "mrcp", activeSemesterId: null },
  "clean answer unchanged",
);

// The blank-dropdown case: the session points at a removed cohort.
eq(
  normalizeMyCohorts({ memberships: [row("batch-61", { isPrimary: true }), row("mrcp")], activeCohortId: "ghost" }).activeCohortId,
  "batch-61",
  "stale active pointer falls back to the primary",
);
eq(
  normalizeMyCohorts({ memberships: [row("batch-62"), row("mrcp")], activeCohortId: null }).activeCohortId,
  "batch-62",
  "no active pointer and no primary falls back to the first membership",
);

// Duplicated rows collapse to the first, so keys and labels never double.
eq(
  normalizeMyCohorts({ memberships: [row("batch-61", { isPrimary: true }), row("batch-61", { isPrimary: true }), row("mrcp")], activeCohortId: "batch-61" })
    .memberships.map((m) => m.cohortId),
  ["batch-61", "mrcp"],
  "duplicate cohort rows are dropped",
);

// A label-less row is named by its id, never rendered as "· primary".
eq(
  normalizeMyCohorts({ memberships: [{ cohortId: "batch-61", kind: "batch", isPrimary: true }, row("mrcp")], activeCohortId: "batch-61" })
    .memberships[0].label,
  "batch-61",
  "missing label falls back to the cohort id",
);

// Rows without a usable id are dropped; garbage answers are null (the
// switcher hides, exactly as it does for a pre-route Worker).
eq(
  normalizeMyCohorts({ memberships: [{ label: "no id" }, null, "batch-61", row("mrcp")], activeCohortId: "mrcp" })
    .memberships.map((m) => m.cohortId),
  ["mrcp"],
  "id-less rows are dropped",
);
eq(normalizeMyCohorts(null), null, "null answer is null");
eq(normalizeMyCohorts({ memberships: null, activeCohortId: null }), null, "null memberships is null");
eq(normalizeMyCohorts({ memberships: [], activeCohortId: "ghost" }), { memberships: [], activeCohortId: null, activeSemesterId: null }, "empty list has no active cohort");

// Semesters: open and requestable rows pass through cleaned — duplicate
// and id-less rows drop, a nameless semester is named by its id, an
// unknown request status reads as never-asked, and an approved request
// opens the semester even when the open flag lags it.
eq(
  normalizeMyCohorts({
    memberships: [row("batch-61", {
      isPrimary: true,
      semesterId: "sem-9",
      semesters: [
        { id: "sem-9", name: "Semester 9", open: true, requestStatus: "approved" },
        { id: "sem-10", open: false, requestStatus: "approved" },
        { id: "sem-11", label: "Semester 11", open: false, requestStatus: "pending" },
        { id: "sem-12", name: "Semester 12", open: false, requestStatus: "weird" },
        { id: "sem-9", name: "Duplicate", open: true, requestStatus: "approved" },
        { name: "No id", open: true },
        null,
      ],
    })],
    activeCohortId: "batch-61",
    activeSemesterId: "sem-10",
  }),
  {
    memberships: [row("batch-61", {
      isPrimary: true,
      semesterId: "sem-9",
      semesters: [
        { id: "sem-9", name: "Semester 9", open: true, requestStatus: "approved" },
        { id: "sem-10", name: "sem-10", open: true, requestStatus: "approved" },
        { id: "sem-11", name: "Semester 11", open: false, requestStatus: "pending" },
        { id: "sem-12", name: "Semester 12", open: false, requestStatus: "none" },
      ],
    })],
    activeCohortId: "batch-61",
    activeSemesterId: "sem-10",
  },
  "semester list is cleaned and an approved request opens its semester",
);

// A claimed active semester that is closed (or not listed) falls back to
// the enrolled semester; a pre-semester Worker answer (no list at all)
// keeps the cohort-only shape the switcher already handled.
eq(
  normalizeMyCohorts({
    memberships: [row("batch-61", {
      isPrimary: true,
      semesterId: "sem-9",
      semesters: [
        { id: "sem-9", name: "Semester 9", open: true, requestStatus: "approved" },
        { id: "sem-10", name: "Semester 10", open: false, requestStatus: "pending" },
      ],
    })],
    activeCohortId: "batch-61",
    activeSemesterId: "sem-10",
  }).activeSemesterId,
  "sem-9",
  "closed claimed active semester falls back to the enrolled semester",
);
eq(
  normalizeMyCohorts({
    memberships: [{ cohortId: "batch-61", label: "Batch 61", isPrimary: true, semesterId: "sem-9" }],
    activeCohortId: "batch-61",
  }),
  {
    memberships: [row("batch-61", { label: "Batch 61", isPrimary: true, semesterId: "sem-9" })],
    activeCohortId: "batch-61",
    activeSemesterId: "sem-9",
  },
  "legacy answer without semesters keeps the cohort-only shape",
);

// The Worker's own spelling — {label, access, request:{status}} — reads
// as the same menu state as the flat spelling above.
eq(
  normalizeMyCohorts({
    memberships: [row("batch-61", {
      isPrimary: true,
      semesterId: "sem-9",
      semesters: [
        { id: "sem-9", slug: "sem-9", label: "Semester 9", status: "active", sortOrder: 9, access: "open", isHome: true, request: null },
        { id: "sem-10", slug: "sem-10", label: "Semester 10", status: "active", sortOrder: 10, access: "requestable", isHome: false, request: { id: "r1", status: "rejected", createdAt: 1, decidedAt: 2 } },
        { id: "sem-11", slug: "sem-11", label: "Semester 11", status: "active", sortOrder: 11, access: "requestable", isHome: false, request: null },
      ],
    })],
    activeCohortId: "batch-61",
    activeSemesterId: "sem-9",
    homeCohortId: "batch-61",
    homeSemesterId: "sem-9",
  }).memberships[0].semesters,
  [
    { id: "sem-9", name: "Semester 9", open: true, requestStatus: "none" },
    { id: "sem-10", name: "Semester 10", open: false, requestStatus: "rejected" },
    { id: "sem-11", name: "Semester 11", open: false, requestStatus: "none" },
  ],
  "Worker semester spelling normalises to the same menu state",
);

// Placement: the cohort choice lives in the profile menu. A top-bar
// control squeezed search on phones and truncated long cohort labels.
const shell = readFileSync("src/components/osler/app-shell.tsx", "utf8");
const switcher = readFileSync("src/components/osler/cohort-switcher.tsx", "utf8");
if (!shell.includes("{cloudSession && <CohortMenuSection />}")) {
  failures.push("profile menu must render CohortMenuSection for cloud sessions");
}
if (shell.includes("<CohortSwitcher")) {
  failures.push("top bars must not render a cohort switcher");
}
if (!switcher.includes("DropdownMenuRadioGroup") || switcher.includes("SelectTrigger")) {
  failures.push("cohort choice must be radio items in the profile menu, not a top-bar select");
}

// The batch name itself must stay readable at phone width: in the old
// 256px menu a real Arabic batch label had ~182px and truncated to an
// ellipsis, hiding which cohort was active. The menu is w-72 and the
// label wraps instead of truncating (verified at 390px ar/dark).
if (!shell.includes('className="w-72 max-w-[calc(100vw-1rem)]"')) {
  failures.push("profile menu must be w-72 so cohort names fit at 390px");
}
if (!switcher.includes('className="block break-words font-medium leading-snug">{cohort.label}')) {
  failures.push("cohort label must wrap, not truncate, in the profile menu");
}
// Same rule one level down: a long bilingual semester name truncated to
// "...mology" at 390px, hiding which semester was active/requestable.
if (switcher.includes("truncate")) {
  failures.push("semester and request labels must wrap, not truncate, in the profile menu");
}
// The logo buttons hide their visible name below lg/sm, so without an
// aria-label they were unnamed 24px targets on phones and tablets.
if ((shell.match(/aria-label=\{t\("app\.name"\)\}/g) || []).length !== 2) {
  failures.push("both logo buttons must carry the app name as their accessible name");
}

if (failures.length) {
  console.error(`test-cohort-memberships: ${failures.length} failure(s)\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("test-cohort-memberships: ok");
