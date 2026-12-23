#!/usr/bin/env node
/**
 * A resumed qbank session must not become a timed exam without a clock -
 * `npm run test:qbank-resume`.
 *
 * A timed session stores an absolute `timeEndsAt`, so a resume keeps its real
 * remaining time and an exam whose deadline passed while the app was closed
 * expires instead of restarting. A session saved by a build that predates that
 * field has no deadline, and the runner's timer then counts elapsed time with
 * no expiry at all: a timed exam that quietly becomes untimed.
 *
 * The rule: do not invent a deadline to make the resume look clean. Resume the
 * attempt (the answers are real), and say the clock is gone.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const OUT = "out/.qbank-resume.cjs";
runNpx(["esbuild", "src/lib/osler/qbank/resume.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"]);
const { decideResume, hasExplicitQbankDestination } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const NOW = 1_000_000_000_000;
const base = { sessionId: "s1", questions: [1, 2, 3], startedAt: NOW - 60_000, mode: "timed", timeEndsAt: NOW + 600_000 };

// ── the honest resumes ─────────────────────────────────────────────────────
{
  const d = decideResume(base, NOW);
  check(d.resume === true && d.timerLost === false, "a timed session with a deadline resumes with its clock");
  const u = decideResume({ ...base, mode: "tutor", timeEndsAt: undefined }, NOW);
  check(u.resume === true && u.timerLost === false, "an untimed session never reports a lost timer");
}

// ── the one that used to lie ───────────────────────────────────────────────
{
  const d = decideResume({ ...base, timeEndsAt: undefined }, NOW);
  check(d.resume === true, "a timed session with no deadline still resumes (the answers are real)");
  check(d.timerLost === true, "a timed session with no deadline must report the lost clock");
  const nan = decideResume({ ...base, timeEndsAt: Number.NaN }, NOW);
  check(nan.timerLost === true, "a NaN deadline is not a deadline");
}

// ── the existing gates still hold ──────────────────────────────────────────
{
  check(decideResume(null, NOW).resume === false, "nothing to resume");
  check(decideResume({ ...base, completedAt: NOW }, NOW).resume === false, "a completed session is not resumed");
  check(decideResume({ ...base, isReview: true }, NOW).resume === false, "a review is not resumed");
  check(decideResume({ ...base, questions: [] }, NOW).resume === false, "a session with no questions is not resumed");
  check(decideResume({ ...base, sessionId: "" }, NOW).resume === false, "a session with no id is not resumed");
  check(decideResume({ ...base, startedAt: NOW - 8 * 24 * 60 * 60 * 1000 }, NOW).resume === false, "a week-old attempt is not resumed");
}

// ── the runner uses it, and says so ────────────────────────────────────────
{
  const studio = readFileSync("src/components/osler/qbank-studio/index.tsx", "utf8");
  check(/const decision = decideResume\(candidate as SessionData \| null\)/.test(studio), "the resume path must use the decision");
  check(/if \(decision\.resume && candidate\)/.test(studio), "the gate must come from the decision, not a second copy of the rules");
  check(/decision\.timerLost/.test(studio), "the runner must act on a lost clock");
  check(/qbank\.session\.timerLost/.test(studio), "the runner must say the clock is gone");
  for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
    check(readFileSync(dict, "utf8").includes('"qbank.session.timerLost"'), `${dict} is missing qbank.session.timerLost`);
  }
}

// ── an arrival that named its destination is not overridden ────────────
{
  check(hasExplicitQbankDestination({}) === false, "a bare /qbank arrival may auto-restore");
  check(hasExplicitQbankDestination({ tab: null }) === false, "no tab is not a destination");
  check(hasExplicitQbankDestination({ tab: "tracker" }) === true, "?tab=tracker lands on the tracker, not back in the quiz");
  check(hasExplicitQbankDestination({ tab: "review" }) === true, "?tab=review is a destination");
  check(hasExplicitQbankDestination({ tab: "nonsense" }) === false, "an unknown tab names nothing the hub can show");
  check(hasExplicitQbankDestination({ folder: "f1" }) === true, "a folder deep link is a destination");
  check(hasExplicitQbankDestination({ examId: "e1" }) === true, "an exam result is a destination");
  check(hasExplicitQbankDestination({ reviewSessionId: "s1" }) === true, "a review deep link is a destination");
  check(hasExplicitQbankDestination({ retakeSessionId: "s1" }) === true, "a retake deep link is a destination");
  check(hasExplicitQbankDestination({ examLaunch: true }) === true, "an exam launch is a destination");
  const studio = readFileSync("src/components/osler/qbank-studio/index.tsx", "utf8");
  check(/hasExplicitQbankDestination\(\{/.test(studio), "the restore effect must consult the destination rule");
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} qbank resume problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - a timed session without a stored deadline resumes as untimed, and says so");
