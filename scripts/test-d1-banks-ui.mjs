#!/usr/bin/env node
/**
 * D1 banks launch from the Custom tab and run in the normal quiz view -
 * `npm run test:d1-banks-ui`.
 *
 * The contract that must not drift: banks are picked with a topic selector
 * in Custom (not a separate runner on Content), a tutor sitting's questions
 * enter with their key for instant feedback while a timed sitting's enter
 * key-stripped, the server grades and records every answer either way, and
 * the source's pass rate is labelled as the source's and shown only after
 * answering.
 */
const CLAIM = "source: the D1 Custom builder, studio grading and explanation labels in both dictionaries, checked against the server-graded contract";
import { readFileSync, existsSync } from "node:fs";

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const read = (p) => readFileSync(p, "utf8");

const builder = read("src/components/osler/qbank/d1-custom-builder.tsx");
const createTab = read("src/components/osler/qbank/create-test-tab.tsx");
const home = read("src/components/osler/qbank/home-view.tsx");
const studio = read("src/components/osler/qbank-studio/index.tsx");
const explanation = read("src/components/osler/qbank/explanation-card.tsx");
const cloud = read("src/lib/osler/cloud.ts");

// ── launch surface: Custom tab, topic selector, normal quiz view ───────────
check(!existsSync("src/components/osler/qbank/d1-banks-section.tsx"), "the old Content-tab bank runner stays gone");
check(!/D1BanksSection/.test(home), "banks no longer mount on the Content tab");
check(/<D1CustomBuilder/.test(createTab), "the bank builder mounts in the Custom tab");
check(/listD1BankTopics\(/.test(builder) && /listD1Questions\(/.test(builder), "topics and questions read through the client module");
check(/subtopics/.test(builder) && /Checkbox/.test(builder), "the selector is a topic/subtopic checklist");
check(/onSelectionChange/.test(builder) && !/startTest/.test(builder), "banks report selection to the page instead of starting separately");
check(/d1Summary\.available/.test(createTab) && /onStartCustomSession\(finalPool,/.test(createTab), "the shared summary and Start launch banks with packs in one test");

// ── tutor keyed in, timed key-stripped in, server-graded out ───────────────
check(/testMode === "tutor" \? "tutor" : "exam"/.test(createTab), "the sitting's mode decides whether the key is fetched");
check(/mode,/.test(builder) && /q\.correctAnswers\?\.\[0\] \?\? -1/.test(builder), "tutor questions carry the key, exam questions stay key-stripped");
check(/d1BankId: bank\.id/.test(builder), "bank questions keep their bank origin in the session");
check(/questions\[idx\]\?\.correct >= 0\) revealed\[idx\] = true/.test(studio), "a keyed bank answer reveals instantly, before the recording round-trip");
check(/answerD1Question\(q\.d1BankId!, q\.id, chosen\)/.test(studio), "an answer must be sent to the server to grade");
check(/correct: result\.correctAnswers\[0\]/.test(studio), "the server verdict still patches in from the response");
check(!/sourcePassRate/.test(builder), "the list payload has no source rate to show before answering");

// ── the source's rate is the source's, and only after answering ────────────
check(/q\.d1SourceRate &&/.test(explanation), "the source's rate is shown only with the graded explanation");
check(/qbank\.banks\.sourceRate/.test(explanation), "the source's rate must carry its own label");

// ── a failure is not an empty list ─────────────────────────────────────────
check(/kind: "failed"/.test(builder), "the builder must model a failed load");
check(builder.indexOf('state.kind === "failed"') < builder.indexOf("state.banks.length === 0"), "failure must be decided before the empty case");
check(/role="alert"/.test(builder), "the failure must be announced");
check(/state\.kind === "loading"\) return null/.test(builder), "no loading indicator paints over the Custom tab while banks load");

// ── a guest reaches the banks, and never reads seam jargon ─────────────────
check(/async function requestBank/.test(cloud), "bank calls go through the session-or-guest helper");
check(/ensureGuestCredential\(\)/.test(cloud.slice(cloud.indexOf("async function requestBank"))), "a guest mints a credential before asking for banks");
check(!/requestWithAuthRetry[^\n]*question-banks/.test(cloud), "no bank call bypasses the guest credential");
check(/qbank\.banks\.loadFailedBody/.test(builder), "the failure body is translated copy");
check(/export async function listD1Banks/.test(cloud) && /export async function listD1BankTopics/.test(cloud) && /export async function answerD1Question/.test(cloud), "the client calls must exist");

const DICTS = ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"].map(read);
for (const key of [
  "qbank.banks.title",
  "qbank.banks.loadFailed",
  "qbank.banks.loadFailedBody",
  "qbank.banks.empty",
  "qbank.banks.sourceRate",
  "qbank.banks.customHint",
  "qbank.banks.uncategorized",
]) {
  check(DICTS.every((d) => d.includes(`"${key}"`)), `both dictionaries must carry ${key}`);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} student bank screen problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - Custom-tab launch, topic selector, tutor-keyed/timed-stripped, server-graded, source rate labelled");
