#!/usr/bin/env node
/**
 * Daily study plan mix: slices sum to the session, exam pressure is honest.
 *
 * CLAIM: runs: buildStudyPlan from src/lib/osler/study-plan.ts, bundled
 * with esbuild and executed on the due, weak and exam-pressure cases below.
 */
const CLAIM = "runs: buildStudyPlan from study-plan.ts, executed on the due, weak and exam-pressure cases below";
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/lib/osler/study-plan.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--outfile=out/.study-plan.cjs",
  "--log-level=error",
]);
const { buildStudyPlan } = createRequire(import.meta.url)("../out/.study-plan.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${label}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
  }
};

let p = buildStudyPlan({ dueReviews: 100, weakTopics: 3, daysToExam: null });
eq([p.due, p.weak, p.fresh, p.total], [12, 9, 9, 30], "balanced");

p = buildStudyPlan({ dueReviews: 100, weakTopics: 3, daysToExam: 1 });
eq([p.due, p.weak, p.fresh, p.total], [17, 13, 0, 30], "imminent: no fresh, exact total");

p = buildStudyPlan({ dueReviews: 100, weakTopics: 3, daysToExam: 7 });
eq([p.due, p.weak, p.fresh, p.total], [14, 12, 4, 30], "near: exact total");

p = buildStudyPlan({ dueReviews: 2, weakTopics: 0, daysToExam: null });
eq([p.due, p.weak, p.fresh, p.total], [2, 0, 28, 30], "spare to fresh");

p = buildStudyPlan({ dueReviews: 0, weakTopics: 2, daysToExam: 7 });
eq(p.pressure, "near", "near pressure");
if (p.fresh >= 9) failures.push("near fresh should shrink");
eq(p.total, 30, "near with no due stays full via weak");

p = buildStudyPlan({ dueReviews: 0, weakTopics: 0, daysToExam: 7 });
eq([p.due, p.weak, p.fresh, p.total], [0, 0, 30, 30], "near with nothing weak fills with fresh");

p = buildStudyPlan({ dueReviews: 3, weakTopics: 0, daysToExam: 1 });
eq([p.due, p.weak, p.fresh, p.total], [3, 0, 0, 3], "exam eve stays short and honest");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`study plan: ok\n  ${CLAIM}`);
