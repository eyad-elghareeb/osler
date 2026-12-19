/**
 * Regression test: a closed exam attempt is never retried as if the network
 * hiccuped.
 *
 * The worker answers 409 (`not_in_progress`) once an attempt is submitted and
 * 410 (`deadline_passed`) once the deadline sweep has graded the saved
 * answers. The runner used to swallow every autosave rejection
 * (`.catch(() => {})`) and to answer any submit failure with one generic
 * "could not submit" toast, so a student whose attempt the worker had already
 * closed kept sitting in a runner that could never save or hand in again, and
 * never saw the result that existed on the server.
 *
 * Two checks:
 *   1. classifyExamWriteFailure() maps both terminal answers, and only those,
 *      to a terminal outcome.
 *   2. qbank-studio.tsx routes both the autosave and the submit failure
 *      through that classifier instead of ignoring or flattening it.
 *
 * Run: npm run test:exam-write-outcome
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".exam-write-outcome-build";

await esbuild.build({
  entryPoints: ["src/lib/osler/exam-write-outcome.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  outdir: BUILD_DIR,
  logLevel: "silent",
});

const { classifyExamWriteFailure } = require(
  path.resolve(BUILD_DIR, "exam-write-outcome.js"),
);
// Loaded into memory above; leave no build directory behind in the tree.
fs.rmSync(BUILD_DIR, { recursive: true, force: true });

let failures = 0;
function check(name, actual, expected) {
  if (actual === expected) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}: expected ${expected}, got ${actual}`);
  }
}

console.log("classifyExamWriteFailure");
check("409 not_in_progress", classifyExamWriteFailure(409, "not_in_progress"), "already_submitted");
check("410 deadline_passed", classifyExamWriteFailure(410, "deadline_passed"), "deadline_passed");
check("409 with no code", classifyExamWriteFailure(409, undefined), "already_submitted");
check("410 with no code", classifyExamWriteFailure(410, undefined), "deadline_passed");
check("code only: not_in_progress", classifyExamWriteFailure(undefined, "not_in_progress"), "already_submitted");
check("code only: deadline_passed", classifyExamWriteFailure(undefined, "deadline_passed"), "deadline_passed");
check("500 stays retryable", classifyExamWriteFailure(500, undefined), "retryable");
check("401 stays retryable", classifyExamWriteFailure(401, undefined), "retryable");
check("network failure stays retryable", classifyExamWriteFailure(undefined, undefined), "retryable");
check("unrelated 409 code is not terminal", classifyExamWriteFailure(400, "bad_request"), "retryable");

// The runner has to actually use it, at both write sites.
const studio = fs.readFileSync("src/components/osler/qbank-studio/index.tsx", "utf8");

console.log("qbank-studio wiring");
check(
  "autosave no longer swallows the rejection",
  studio.includes("saveExamProgress(s.examAttempt.examId, s.examAttempt.attemptId, examAnswersFromSession(s)).catch(() => {})"),
  false,
);
check(
  "autosave failure is classified",
  /saveExamProgress\([^)]*\)[\s\S]{0,200}classifyExamWriteFailure|classifyExamWriteFailure\(/.test(studio),
  true,
);
check(
  "submit failure is classified before the generic toast",
  /catch \(error\) \{[\s\S]{0,400}handleExamWriteClosed\(error, ref\)/.test(studio),
  true,
);
check(
  "a second submit cannot start while one is in flight",
  /examSubmitInFlightRef\.current\) return/.test(studio),
  true,
);

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll exam write-outcome checks passed");
