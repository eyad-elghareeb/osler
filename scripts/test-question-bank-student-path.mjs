#!/usr/bin/env node
/**
 * The student path for a D1 bank: answers only in an explicit tutor list
 * (exam mode and a missing mode never carry them), source numbers
 * labelled, and rates per bank - `npm run test:question-bank-student-path`.
 *
 * His decision was per bank, not merged. That is a property of the query, not
 * of a view, so it is checked at the query: every rate is filtered by bank_id,
 * and nothing here offers a cross-bank figure.
 */
const CLAIM = "source: the student bank queries and payload shapes in question-banks.ts, the cohort scope on each student route, and the unavailable label in both dictionaries";
import { readFileSync } from "node:fs";

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const src = readFileSync("cloudflare/worker/src/question-banks.ts", "utf8");

const studentSection = src.slice(src.indexOf("async function resolveStudentBank"), src.indexOf("/** POST /v1/question-banks/:id/answer"));
const answerSection = src.slice(src.indexOf("async function answerQuestion"), src.indexOf("export async function handleQuestionBankStudentRoutes"));
const studentRoutes = src.slice(
  src.indexOf("export async function handleQuestionBankStudentRoutes"),
  src.indexOf("export async function handleQuestionBankRoutes"),
);

// ── answers ride only with an explicit tutor mode ──────────────────────────
check(studentSection.length > 0, "the student question reader must exist");
// The key columns join the select only behind the tutor flag, so an exam
// (or modeless) payload cannot leak them through a mapping slip.
check(/tutor \? ", correct, explanation" : ""/.test(studentSection), "the key columns are selected only in tutor mode");
check(!/source_pass_rate|ppl_taken|corr_taken/.test(studentSection), "the list must not select the source's numbers in any mode");
check(/if \(tutor\) \{/.test(studentSection) && /correctAnswers/.test(studentSection), "the tutor payload carries correctAnswers and explanation");
check(/\.\.\.\(tutorKey \?\? \{\}\)/.test(studentSection), "outside tutor mode the answer fields are absent, not null");
check(/parseOptionalEnum\(modeParams\[0\], \["tutor", "exam"\]/.test(studentSection), "mode is an exact tutor/exam enum, never a truthy guess");
check(/modeParams\.length > 1 \? null/.test(studentSection), "a duplicated mode param is refused, not first-wins");
check(/code: "invalid_mode"/.test(studentSection), "a tampered mode is a 400 invalid_mode");
check(/studentBankTopics/.test(studentSection), "the topic tree reader exists beside the list");

// ── the answer is graded server-side and recorded with its bank ────────────
check(/const isCorrect = correct\.length === chosen\.length/.test(answerSection), "grading happens on the server");
check(/INSERT INTO question_bank_attempts \(id, user_id, bank_id, question_id, chosen, correct, answered_at\)/.test(answerSection), "an answer is recorded with its bank");
check(/WHERE user_id = \? AND bank_id = \?/.test(answerSection), "a student's rate is filtered by bank");
check(!/SELECT COUNT\(\*\) AS n, SUM\(correct\) AS ok FROM question_bank_attempts WHERE user_id = \?"/.test(answerSection), "there must be no cross-bank rate");
check(/source: row\.source_pass_rate != null/.test(answerSection), "the source's rate is returned as the source's");
check(/bankStats:/.test(answerSection), "the student's own rate comes back separately from the source's");

// ── the student namespace cannot reach admin routes ────────────────────────
check(!/question_banks/.test(studentRoutes.slice(0, studentRoutes.indexOf("return ctx.json"))), "student routes must not touch the registry's admin tables directly");
check(/if \(!pathUnder\(path, "\/v1\/question-banks"\)\) return null;/.test(studentRoutes), "the student handler owns only its own prefix");
check(!/if \(!ctx\.isAdmin\) return ctx\.json\(\{ error: "Forbidden" \}/.test(studentRoutes), "the student path must not be gated on admin");

// ── what a student may see of a bank ───────────────────────────────────────
check(/return \{ id: row\.id, slug: row\.slug, name: row\.name, questions: count, available, paid: !!row\.paid_pack_id, semesterId: row\.semester_id \?\? null \};/.test(src), "the bank list exposes no binding or table name");
check(/allowedPaidPacks\(ctx, db/.test(src) && /const visible =/.test(src), "a paid bank the caller cannot open is omitted from the list");
// The paid refusal is the missing-bank 404, with no purchase/account code:
// this door shows no purchase prompt, so a distinct 403 would only confirm
// to anyone probing ids that the paid bank exists.
const paidRefusal = src.slice(src.indexOf("function bankPaidRefusal"), src.indexOf("async function openBanksForStudent"));
check(paidRefusal.length > 0, "the paid-bank refusal must exist");
check(/return ctx\.json\(\{ error: "Bank not found" \}, 404, ctx\.origin, ctx\.log\);/.test(paidRefusal), "a paid bank the caller cannot open refuses as 404 Bank not found");
check(!/pack_requires_purchase|pack_needs_account/.test(paidRefusal), "the paid-bank refusal carries no pack codes");
check((src.match(/bankPaidRefusal\(ctx, bank,/g) ?? []).length === 2, "paid questions and answers both refuse through bankPaidRefusal");

// ── a read that failed is not a bank that is empty ─────────────────────────
// The class of bug this catches: a failed count rendered as "0 questions", and
// a failed question read rendered as "this bank has no questions yet".
const listSection = src.slice(src.indexOf("async function openBanksForStudent"), src.indexOf("async function resolveStudentBank"));
check(/let available = false;/.test(listSection), "a bank starts unavailable until its table is counted");
check(/available = true;/.test(listSection), "the bank is only available once the count succeeded");
check(!/count = 0;\n\s*\}/.test(listSection), "a failed count must not fall through as 0 questions");
check(/available/.test(listSection), "the list tells the screen whether the count was real");

const swallow = studentSection.slice(studentSection.indexOf("catch"));
check(!/questions: \[\], total: 0/.test(studentSection), "a failed question read must not be returned as an empty bank");
check(/code: "bank_unavailable"/.test(swallow) && /503/.test(swallow), "a failed question read returns 503 bank_unavailable");

// ── the screen shows what the server said ─────────────────────────────────
const ui = readFileSync("src/components/osler/qbank/d1-custom-builder.tsx", "utf8");
check(/bank\.available/.test(ui), "the bank checklist branches on available");
check(/qbank\.banks\.unavailable/.test(ui), "an unavailable bank says so instead of showing a count");
const en = readFileSync("src/lib/osler/i18n/en.ts", "utf8");
const ar = readFileSync("src/lib/osler/i18n/ar.ts", "utf8");
check(/qbank\.banks\.unavailable/.test(en) && /qbank\.banks\.unavailable/.test(ar), "the unavailable label exists in both languages");
const cloud = readFileSync("src/lib/osler/cloud.ts", "utf8");
check(/available: boolean;/.test(cloud), "the client type carries available");

// ── a student sees only their own cohort's banks ──────────────────────────
// The registry is cohort-scoped (migration 0038) and the student path
// predates it. The scope is the request's cohort, never one the request
// names: ?cohort=all is the staff view and must not widen a student.
check(/bankCohortScope\(ctx\)/.test(listSection), "the bank list is scoped to the request's cohort");
check((src.match(/rowInScope\(bank, bankCohortScope\(ctx\)\)/g) ?? []).length === 2, "the shared resolver (topics + questions) and answering both refuse another cohort's bank");
check(!/bankCohortScope\(ctx, ctx\.url\.searchParams/.test(src.slice(src.indexOf("Student read path"))), "the student path never honours a cohort the request names");

if (failures.length) {
  console.error(`FAIL - ${failures.length} student path problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - answers only in tutor mode, source numbers labelled, rates per bank");
