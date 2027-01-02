#!/usr/bin/env node
/**
 * Cohort panel controls mirror the Worker's slice - `npm run test:cohort-panel-gating`.
 *
 * The Worker confines cohort writes to the slice a staff grant covers:
 * cohort flags and semester creation need a whole-batch (or instance)
 * grant, a semester's flags/archive need that semester's slice
 * (cloudflare/worker/src/admin.ts, canManageBatch). The panel used to
 * offer every switch enabled to a semester-bound batch admin, so the
 * whole-cohort switches, sibling semesters and the add-semester form
 * only ever produced a 403 toast. Revoking a grant was also a single
 * unconfirmed click.
 *
 * Source-level on purpose, like test-admin-capability-gates: the gate
 * expressions must stay attached to the controls they gate.
 *
 * CLAIM: source: cohorts-panel.tsx as written - the gate expressions
 * attached to the cohort/semester controls, the revoke confirm, and
 * the EN+AR keys for it.
 */
import { readFileSync } from "node:fs";

const CLAIM = "source: cohorts-panel.tsx gate wiring and the EN+AR revoke keys as written";
void CLAIM;

const panel = readFileSync("src/components/osler/admin/cohorts-panel.tsx", "utf8");
const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

check(
  /const canManageCohort = \(id: string\) => isInstance \|\| wholeBatches\.has\(id\);/.test(panel),
  "canManageCohort must be instance-or-whole-batch",
);
check(
  /const canManageSemester = \(cohortId: string, semesterId: string\) =>/.test(panel) &&
    /g\.cohortId === cohortId && g\.semesterId === semesterId/.test(panel),
  "canManageSemester must accept the semester's own grant slice",
);
for (const [what, needle] of [
  ["cohort listed switch", "disabled={busy === cohort.id || !canManageCohort(cohort.id)}"],
  ["semester switch/archive", "disabled={busy === semester.id || !canManageSemester(cohort.id, semester.id)}"],
]) {
  check(panel.includes(needle), `${what} must be disabled outside its slice (${needle})`);
}
check(
  (panel.match(/!canManageCohort\(cohort\.id\)/g) || []).length >= 2,
  "both cohort flag switches must carry the whole-batch gate",
);
check(
  (panel.match(/!canManageSemester\(cohort\.id, semester\.id\)/g) || []).length >= 3,
  "both semester switches and the archive button must carry the semester gate",
);
check(
  panel.includes("{canManageCohort(cohort.id) ? ("),
  "the add-semester form must render only for whole-batch managers",
);
check(
  !panel.includes("{canManageBatch(cohort.id) ? ("),
  "the add-semester form must not use the any-slice canManageBatch gate",
);
// Revoke is destructive and immediate server-side: it must sit behind a
// confirm dialog, not on the row button's own click.
check(panel.includes("AlertDialogTrigger"), "grant revoke must open a confirm dialog");
check(
  /AlertDialogAction[\s\S]{0,400}revokeStaffGrant\(grant\.id\)/.test(panel),
  "revokeStaffGrant must fire from the dialog's confirm action",
);
for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
  const src = readFileSync(dict, "utf8");
  for (const key of ["admin.staff.revokeConfirmTitle", "admin.staff.revokeConfirmDesc"]) {
    check(src.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

// Revoke mirrors mayGrant's rank, not just the slice: a batch_admin
// offered Revoke on a peer batch_admin row (their own included) only
// met the Worker's 403 after confirming. Only instance, or a
// batch_admin revoking a content_admin in their slice, may see it.
check(
  panel.includes("const canRevokeGrant = (grant: AdminStaffGrant) =>") &&
    panel.includes('grant.role === "content_admin"'),
  "canRevokeGrant must require the content_admin rank below batch_admin",
);
check(
  panel.includes('grant.role === "instance_admin" && !!identity && grant.userId === identity.user.id'),
  "revoke must hide on the actor's own instance grant (Worker refuses it)",
);
check(
  panel.includes("{canGrant && canRevokeGrant(grant) ? ("),
  "the revoke control must render only through canRevokeGrant",
);
// Repeated visible labels need distinct accessible names: three
// "Listed" switches (cohort + each semester) are indistinguishable
// to a screen reader without the subject in the aria-label.
check(
  panel.includes("aria-label={`${label} — ${subject}`}") &&
    (panel.match(/subject=/g) || []).length >= 4,
  "every FlagSwitch must name its cohort/semester subject",
);
check(
  panel.includes('aria-label={`${t("admin.staff.revoke")} — ${grant.displayName'),
  "each revoke button must name whose grant it revokes",
);

// Form rows: hint text under only some fields made sm:items-end stagger
// the labels (Batch id high, Name low, Type mid - measured screenshots
// 820/1280, review r4). Labels must start level; the submit button
// carries the label-height offset to sit on the input row instead.
check(
  !panel.includes("sm:items-end") && (panel.match(/sm:items-start/g) || []).length >= 3,
  "cohort form grids must align labels at the top, not items-end",
);
check(
  (panel.match(/sm:mt-6/g) || []).length === 3,
  "each cohort form submit must offset by the label height to the input row",
);

if (failures.length) {
  console.error("test:cohort-panel-gating — cohort panel gates drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log("OK  - cohort panel controls mirror the Worker slice and revoke rank; revoke is confirmed");
