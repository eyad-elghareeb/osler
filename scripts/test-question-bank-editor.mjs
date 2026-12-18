#!/usr/bin/env node
/**
 * The question editor saves on Save, and never presents a source's numbers as
 * ours - `npm run test:question-bank-editor`.
 *
 * Three things can go wrong on a screen like this: it can save while the admin
 * is still typing, it can swallow a validation refusal, and it can make an
 * imported question's published pass rate look like this instance's own. Each
 * one is checked here against the source.
 */
import { readFileSync } from "node:fs";

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const read = (p) => readFileSync(p, "utf8");

const dialog = read("src/components/osler/admin/question-bank-questions-dialog.tsx");
const panel = read("src/components/osler/admin/question-banks-panel.tsx");
const api = read("src/components/osler/admin/admin-api.ts");
const worker = read("cloudflare/worker/src/question-banks.ts");

// ── saving is explicit ─────────────────────────────────────────────────────
const saveCalls = dialog.match(/adminApi\.questionBank(Create|Update)Question/g) ?? [];
check(saveCalls.length === 2, "the editor writes in exactly two places: create and update");
check(/const save = async \(\) => \{/.test(dialog), "there must be one save function");
check(/onClick=\{\(\) => void save\(\)\}/.test(dialog), "the write must hang off the Save button");
for (const block of dialog.split("onChange={").slice(1)) {
  const head = block.slice(0, 220);
  check(!/adminApi\./.test(head), "an onChange must not call the API");
}

// ── a refusal is shown, not swallowed ──────────────────────────────────────
check(/setError\(err instanceof Error \? err\.message : String\(err\)\)/.test(dialog), "the server's refusal must reach the screen");
check(/role="alert"/.test(dialog), "the refusal must be announced");

// ── the source's numbers stay the source's ─────────────────────────────────
check(!/value=\{question\?\.sourcePassRate|value=\{question\?\.sourceDifficulty/.test(dialog), "source numbers must not be editable");
check(/admin\.banks\.questions\.sourceReadOnly/.test(dialog), "an imported question must say where its numbers come from");
check(/admin\.banks\.questions\.sourcePassRate/.test(dialog), "the list must label a source pass rate as the source's");
check(/admin\.banks\.questions\.authoredHere/.test(dialog), "a question written here must say so");
check(/const invalid = validateQuestion\(candidate\);/.test(worker), "the editor must validate with the same rules the backfill uses");
check((worker.match(/validateQuestion\(candidate\)/g) ?? []).length === 2, "both create and update must validate");

// ── the screen itself ──────────────────────────────────────────────────────
check(/max-h-\[85vh\]/.test(dialog) && /overflow-y-auto/.test(dialog), "a long editor must scroll, or Save is off screen");
check(/dir="auto"/.test(dialog) && /unicodeBidi: "isolate"/.test(dialog), "a Latin stem inside an Arabic screen keeps its own direction");
check(/<QuestionBankQuestionsDialog/.test(panel), "the panel must host it");
check(/questionBankQuestions:/.test(api) && /questionBankCreateQuestion:/.test(api) && /questionBankUpdateQuestion:/.test(api), "the client must cover list, create and update");

const DICTS = ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"].map(read);
for (const key of [
  "admin.banks.questions.title",
  "admin.banks.questions.stem",
  "admin.banks.questions.options",
  "admin.banks.questions.save",
  "admin.banks.questions.sourceReadOnly",
  "admin.banks.questions.sourcePassRate",
  "admin.banks.questions.authoredHere",
  "admin.banks.questions.empty",
]) {
  check(DICTS.every((d) => d.includes(`"${key}"`)), `both dictionaries must carry ${key}`);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} question editor problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - the editor saves on Save, shows refusals, and keeps source numbers the source's");
