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
  isPrimary: false, semesterId: null, status: "active", ...extra,
});

// A clean answer passes through untouched.
eq(
  normalizeMyCohorts({ memberships: [row("batch-61", { isPrimary: true }), row("mrcp", { kind: "group" })], activeCohortId: "mrcp" }),
  { memberships: [row("batch-61", { isPrimary: true }), row("mrcp", { kind: "group" })], activeCohortId: "mrcp" },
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
eq(normalizeMyCohorts({ memberships: [], activeCohortId: "ghost" }), { memberships: [], activeCohortId: null }, "empty list has no active cohort");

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

if (failures.length) {
  console.error(`test-cohort-memberships: ${failures.length} failure(s)\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("test-cohort-memberships: ok");
