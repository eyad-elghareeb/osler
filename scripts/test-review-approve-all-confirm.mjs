#!/usr/bin/env node
/**
 * Review queue approve-all confirms before publishing - `npm run test:review-approve-all`.
 *
 * Approving publishes a submission to students. "Approve all" sat
 * beside "Approve selected" and fired the whole pending queue on one
 * click with no dialog, while reject-all (reason dialog) and the
 * staged publish/discard pair already confirm. A misclick on the
 * wrong of the two neighbouring buttons published submissions nobody
 * had opened. Approve-all now confirms with the queue count (EN+AR);
 * approve-selected stays direct because ticking rows is the
 * deliberate act there.
 *
 * Source-level on purpose, like test-cohort-panel-gating: the confirm
 * state must stay attached to the button and the dialog action.
 *
 * CLAIM: source: review-queue.tsx as written - the approve-all button
 * opens the confirm, approveMany fires only from its dialog action,
 * and the EN+AR keys for it.
 */
import { readFileSync } from "node:fs";

const CLAIM = "source: review-queue.tsx approve-all confirm wiring and the EN+AR keys as written";
void CLAIM;

const queue = readFileSync("src/components/osler/admin/review-queue.tsx", "utf8");
const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

check(
  queue.includes("setApproveAllConfirm(true)"),
  "the approve-all button must open the confirm dialog",
);
check(
  !/onClick=\{\(\) => approveMany\(items\.map/.test(queue),
  "no button may approve the whole queue directly on click",
);
check(
  /AlertDialogAction[\s\S]{0,400}approveMany\(items\.map\(\(i\) => i\.id\)\)/.test(queue),
  "approveMany(all) must fire from the dialog's confirm action",
);
check(
  queue.includes("open={approveAllConfirm}"),
  "the confirm dialog must be driven by approveAllConfirm",
);
for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
  const src = readFileSync(dict, "utf8");
  for (const key of ["admin.review.confirmApproveAllTitle", "admin.review.confirmApproveAllBody"]) {
    check(src.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

if (failures.length) {
  console.error("test:review-approve-all — approve-all confirm drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log("OK  - review approve-all confirms with the queue count before publishing");
