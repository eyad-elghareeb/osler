#!/usr/bin/env node
/**
 * The student bank screen claims only what the server returned -
 * `npm run test:d1-banks-ui`.
 *
 * Four things can go wrong here, and each is checked against the source:
 * grading computed in the browser, the source's pass rate presented as the
 * student's, a failed load shown as "no banks", and a rate that crosses banks
 * when the decision was per bank.
 */
const CLAIM = "source: the D1 banks section and its labels in both dictionaries, checked against the server-graded contract";
import { readFileSync } from "node:fs";

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const read = (p) => readFileSync(p, "utf8");

const section = read("src/components/osler/qbank/d1-banks-section.tsx");
const home = read("src/components/osler/qbank/home-view.tsx");
const cloud = read("src/lib/osler/cloud.ts");

// ── grading is the server's ────────────────────────────────────────────────
check(/answerD1Question\(bank\.id, state\.questions\[state\.index\]\.id, state\.chosen\)/.test(section), "an answer must be sent to the server to grade");
check(!/correctAnswers\s*=\s*\[|\.correct\s*===\s*/.test(section), "the screen must not work out the verdict itself");
check(/answered\.result\.correctAnswers\.includes\(i\)/.test(section), "which option was right comes from the response");
check(/answered\.result\.correct\b/.test(section), "the verdict comes from the response");

// ── the source's rate is the source's, and only after answering ────────────
check(/answered\.result\.source &&/.test(section), "the source's rate is shown only once the question is answered");
check(/qbank\.banks\.sourceRate/.test(section), "the source's rate must carry its own label");
check(/qbank\.banks\.yourRate/.test(section), "the student's own tally must be labelled separately");
check(!/sourcePassRate/.test(section), "the list payload has no source rate to show before answering");

// ── per bank, not merged ───────────────────────────────────────────────────
check(/answered\.result\.bankStats\./.test(section), "the tally shown is the bank's own, from the response");
check(!/listD1Banks\(\).*reduce|totalCorrect|acrossBanks/.test(section), "nothing aggregates across banks");

// ── a failure is not an empty list ─────────────────────────────────────────
check(/kind: "failed"/.test(section), "the section must model a failed load");
check(section.indexOf('state.kind === "failed"') < section.indexOf("state.banks.length === 0"), "failure must be decided before the empty case");
check(/role="alert"/.test(section), "the failure must be announced");
check(/state\.kind === "loading"\) return null/.test(section), "no loading indicator paints over the packs while banks load");
check(!/qbank\.banks\.loading/.test(section), "the hidden loading label stays gone");

// ── the screen itself ──────────────────────────────────────────────────────
check(/dir="auto"/.test(section) && /unicodeBidi: "isolate"/.test(section), "a Latin stem inside an Arabic screen keeps its own direction");
check(/<D1BanksSection \/>/.test(home), "the section must be mounted in the qbank area");
check(/listD1Banks\(\)/.test(section) && /listD1Questions\(/.test(section), "the screen reads through the client module");
check(/export async function listD1Banks/.test(cloud) && /export async function answerD1Question/.test(cloud), "the client calls must exist");

// ── a guest reaches the banks, and never reads seam jargon ─────────────────
// Bank routes sit behind the scope seam (session OR guest credential). A
// local-profile student has no session, so the client must mint and present
// the guest credential or every call 401s `no_identity` and the hub paints a
// permanent failure banner over good packs (trial instance, 2026-12-24).
check(/async function requestBank/.test(cloud), "bank calls go through the session-or-guest helper");
check(/ensureGuestCredential\(\)/.test(cloud.slice(cloud.indexOf("async function requestBank"))), "a guest mints a credential before asking for banks");
check(!/requestWithAuthRetry[^\n]*question-banks/.test(cloud), "no bank call bypasses the guest credential");
check(!/\{state\.message\}/.test(section), "the raw server message is never painted for a student");
check(/qbank\.banks\.loadFailedBody/.test(section), "the failure body is translated copy");
check(/max-w-5xl mx-auto[^"]*">\s*<D1BanksSection/.test(home), "the banks section aligns with the content column, never full-bleed");

const DICTS = ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"].map(read);
for (const key of [
  "qbank.banks.title",
  "qbank.banks.loadFailed",
  "qbank.banks.loadFailedBody",
  "qbank.banks.empty",
  "qbank.banks.correct",
  "qbank.banks.incorrect",
  "qbank.banks.sourceRate",
  "qbank.banks.yourRate",
  "qbank.banks.submit",
]) {
  check(DICTS.every((d) => d.includes(`"${key}"`)), `both dictionaries must carry ${key}`);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} student bank screen problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - server-graded, source rate labelled, per-bank tally, failure never shown as empty");
