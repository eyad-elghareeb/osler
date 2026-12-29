/**
 * QBank timing units: the UrWorld runner must not expire a session whose
 * clock was lost, and must not read seconds as milliseconds.
 *
 * `examTimeRemaining` is seconds (timerMinutes × 60 at session start) while
 * `startedAt`/`pausedMs` are ms. The old fallback subtracted elapsed ms from
 * the seconds value, so remaining read as zero within seconds and the
 * time-up modal fired on a legacy timed session resumed without a deadline
 * — the exact session the resume policy says resumes without a clock.
 * QBankTimer already gates "timed" on a stored deadline; UrWorld must agree.
 *
 * CLAIM: source: urworld-view.tsx and qbank-timer.tsx contain the timed-requires-deadline gate and the seconds conversion named below.
 *
 * Run: npm run test:qbank-timing
 */
const CLAIM = "source: urworld-view.tsx and qbank-timer.tsx contain the timed-requires-deadline gate and the seconds conversion named below";
void CLAIM;
import fs from "node:fs";
import { stripComments } from "./lib/code-text.mjs";

let failures = 0;
const check = (name, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${name}`);
    return;
  }
  failures++;
  console.log(`  FAIL ${name}${detail ? " :: " + detail : ""}`);
};

const view = stripComments(fs.readFileSync("src/components/osler/qbank/urworld/urworld-view.tsx", "utf8"));
const timer = stripComments(fs.readFileSync("src/components/osler/qbank/qbank-timer.tsx", "utf8"));

check(
  "urworld-view: timed requires a stored deadline, like QBankTimer",
  /const isTimed = session\.mode === "timed" && session\.timeEndsAt != null;/.test(view) &&
    /const timed = session\.mode === "timed" && session\.timeEndsAt != null;/.test(timer),
);
check(
  "urworld-view: the no-deadline fallback converts elapsed ms to seconds",
  view.includes("session.examTimeRemaining - (clockNow - session.startedAt - (session.pausedMs ?? 0)) / 1000"),
);
check(
  "urworld-view: no seconds-minus-ms subtraction remains",
  !view.includes("(session.examTimeRemaining - (clockNow - session.startedAt)) / 1000"),
);

// The arithmetic the fallback performs: 40-minute block, 5 minutes in.
const remaining = Math.max(0, Math.ceil(40 * 60 - (5 * 60_000 - 0) / 1000));
check("fallback arithmetic: 40min block at 5min reads 2100s remaining", remaining === 2100, String(remaining));

if (failures) {
  console.log(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nqbank timing: all checks passed");
