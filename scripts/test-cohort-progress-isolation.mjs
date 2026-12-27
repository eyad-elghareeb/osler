#!/usr/bin/env node
/**
 * Client progress isolation across cohorts: `npm run test:cohort-progress`.
 *
 * The same pack uid can be published in two cohorts (or two semesters)
 * with different questions, but client progress was keyed `uid:qid`
 * globally — answering in MRCP overwrote batch 61's record, the sync
 * export rebuilt `uid:qid` and collapsed both cohorts into one entry,
 * and every aggregate counted the other cohort's answers. This pins the
 * scoped key, the scope filter, and the legacy-ancestor dedupe in the
 * real storage module.
 *
 * CLAIM: runs: progressKey/progressInScope/scopedProgressRecords from src/lib/osler/storage.ts, bundled with esbuild.
 */
const CLAIM = "runs: progressKey/progressInScope/scopedProgressRecords from src/lib/osler/storage.ts, bundled with esbuild";
import { createRequire } from "node:module";
import esbuild from "esbuild";

const OUT = "out/.cohort-progress.cjs";
await esbuild.build({
  stdin: {
    contents: 'export { progressKey, progressInScope, scopedProgressRecords } from "./src/lib/osler/storage";',
    resolveDir: ".",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: OUT,
  logLevel: "error",
  alias: { "@": "./src" },
});
const { progressKey, progressInScope, scopedProgressRecords } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const b61s9 = { cohortId: "batch-61", semesterId: "b61-s9" };
const b61s10 = { cohortId: "batch-61", semesterId: "b61-s10" };
const mrcp = { cohortId: "mrcp", semesterId: null };

// One pack, three scopes, three keys — and the unscoped legacy shape is
// byte-identical to what pre-scoping clients wrote.
eq(progressKey("cardio", "q1", b61s9), "scope:batch-61|b61-s9|cardio:q1", "scoped key names cohort and semester");
eq(progressKey("cardio", "q1", mrcp), "scope:mrcp|-|cardio:q1", "batch-wide scope key");
eq(progressKey("cardio", "q1", null), "cardio:q1", "unscoped key is the legacy shape");
eq(
  new Set([progressKey("cardio", "q1", b61s9), progressKey("cardio", "q1", b61s10), progressKey("cardio", "q1", mrcp)]).size,
  3,
  "same pack in three scopes is three records",
);

const rec = (over) => ({ uid: "cardio", qid: "q1", engine: "quiz", correct: true, flagged: false, timestamp: 1, ...over });
const records = [
  rec({ cohortId: "batch-61", semesterId: "b61-s9" }),
  rec({ cohortId: "batch-61", semesterId: "b61-s10", correct: false }),
  rec({ cohortId: "mrcp", semesterId: null }),
  rec({ qid: "q2" }), // legacy unscoped
];

eq(scopedProgressRecords(records, b61s9).map((r) => `${r.cohortId ?? "legacy"}:${r.qid}`),
  ["batch-61:q1", "legacy:q2"], "semester 9 sees its own record plus unadopted legacy");
eq(scopedProgressRecords(records, mrcp).map((r) => r.cohortId ?? "legacy"),
  ["mrcp", "legacy"], "MRCP does not see batch 61's record for the same pack");
eq(scopedProgressRecords(records, null).length, 4, "no scope named keeps the pre-switch shape");

// A scoped record supersedes its legacy ancestor for the same question.
const withAncestor = [rec({}), rec({ cohortId: "batch-61", semesterId: "b61-s9" })];
eq(scopedProgressRecords(withAncestor, b61s9).length, 1, "scoped record and legacy ancestor count once");
eq(progressInScope(rec({ cohortId: "mrcp", semesterId: null }), b61s9), false, "other cohort is out of scope");
eq(progressInScope(rec({ cohortId: "batch-61", semesterId: "b61-s10" }), b61s9), false, "other semester is out of scope");

if (failures.length) {
  console.error(`test:cohort-progress - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:cohort-progress - ok");
console.log(`  ${CLAIM}`);
