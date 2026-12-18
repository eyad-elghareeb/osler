#!/usr/bin/env node
/**
 * The student path for a D1 bank: no answers in the list, source numbers
 * labelled, and rates per bank - `npm run test:question-bank-student-path`.
 *
 * His decision was per bank, not merged. That is a property of the query, not
 * of a view, so it is checked at the query: every rate is filtered by bank_id,
 * and nothing here offers a cross-bank figure.
 */
import { readFileSync } from "node:fs";

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const src = readFileSync("cloudflare/worker/src/question-banks.ts", "utf8");

const studentSection = src.slice(src.indexOf("async function studentQuestions"), src.indexOf("async function answerQuestion"));
const answerSection = src.slice(src.indexOf("async function answerQuestion"), src.indexOf("export async function handleQuestionBankStudentRoutes"));
const studentRoutes = src.slice(
  src.indexOf("export async function handleQuestionBankStudentRoutes"),
  src.indexOf("export async function handleQuestionBankRoutes"),
);

// ── the list carries no answer and no source rate ──────────────────────────
check(studentSection.length > 0, "the student question reader must exist");
const listSelect = studentSection.slice(studentSection.indexOf("SELECT id, stem, options"), studentSection.indexOf("FROM ${bank.table_name} WHERE status = 'published' ORDER BY"));
check(!/correct/.test(listSelect), "the list must not select the correct answer");
check(!/source_pass_rate|ppl_taken|corr_taken/.test(listSelect), "the list must not select the source's numbers");
check(!/correct:/.test(studentSection), "the list payload must not carry a correct field");

// ── the answer is graded server-side and recorded with its bank ────────────
check(/const isCorrect = correct\.length === chosen\.length/.test(answerSection), "grading happens on the server");
check(/INSERT INTO question_bank_attempts \(id, user_id, bank_id, question_id, chosen, correct, answered_at\)/.test(answerSection), "an answer is recorded with its bank");
check(/WHERE user_id = \? AND bank_id = \?/.test(answerSection), "a student's rate is filtered by bank");
check(!/SELECT COUNT\(\*\) AS n, SUM\(correct\) AS ok FROM question_bank_attempts WHERE user_id = \?"/.test(answerSection), "there must be no cross-bank rate");
check(/source: row\.source_pass_rate != null/.test(answerSection), "the source's rate is returned as the source's");
check(/bankStats:/.test(answerSection), "the student's own rate comes back separately from the source's");

// ── the student namespace cannot reach admin routes ────────────────────────
check(!/question_banks/.test(studentRoutes.slice(0, studentRoutes.indexOf("return ctx.json"))), "student routes must not touch the registry's admin tables directly");
check(/if \(!path\.startsWith\("\/v1\/question-banks"\)\) return null;/.test(studentRoutes), "the student handler owns only its own prefix");
check(!/if \(!ctx\.isAdmin\) return ctx\.json\(\{ error: "Forbidden" \}/.test(studentRoutes), "the student path must not be gated on admin");

// ── what a student may see of a bank ───────────────────────────────────────
check(/return \{ id: row\.id, slug: row\.slug, name: row\.name, questions: count \};/.test(src), "the bank list exposes no binding or table name");

if (failures.length) {
  console.error(`FAIL - ${failures.length} student path problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - no answers in the list, source numbers labelled, rates per bank");
