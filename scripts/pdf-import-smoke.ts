/**
 * PDF import pipeline smoke test (Content Studio).
 *
 * Runs the real client modules — the shared parsers, the review mapping and
 * the pack-body builder — over fixture text, and asserts the numbers an admin
 * would see. Pure and offline: no PDF bytes, no browser, no network, so it can
 * run anywhere the repo's other smokes run.
 *
 *   npm run smoke:pdf-import
 *   npm run smoke:pdf-import -- /path/to/paper.pdf   (also extracts a real PDF)
 *
 * Usage: node out/.pdf-import-smoke.cjs [pdf …]   (exit 1 on failure)
 */

import { readFileSync } from "node:fs";
import { parseMcqText, parseWrittenText } from "../src/lib/osler/pdf-import/parsers";
import {
  buildPackBody,
  buildQuizReview,
  buildWrittenReview,
  packTitleFromFile,
  readyRows,
  rowReady,
  suggestLanguage,
} from "../src/lib/osler/pdf-import/review";

const failures: string[] = [];
const fail = (message: string) => failures.push(message);
const check = (condition: boolean, message: string) => {
  if (!condition) fail(message);
};

// ── 1. MCQ: inline answers, a key table, one missing key ────────────────────
const mcqPage = [
  "Cardiology midterm 2025",
  "1. Which artery supplies the inferior wall?",
  "A. Left anterior descending",
  "B. Right coronary artery",
  "C. Circumflex",
  "Answer: B",
  "2. Which marker rises first?",
  "A. Troponin",
  "B. Myoglobin",
  "C. CK-MB",
  "Answer: B",
  "3. Which murmur radiates to the axilla?",
  "A. Aortic stenosis",
  "B. Mitral regurgitation",
  "4. Which drug is first line for stable angina?",
  "A. Bisoprolol",
  "B. Digoxin",
  "Answer Key",
  "1-B 2-B 3-B 4-A",
];

const mcq = parseMcqText([mcqPage.join("\n")]);
check(mcq.questions.length === 4, `mcq: expected 4 questions, got ${mcq.questions.length}`);
check(mcq.stats.inlineAnswers === 2, `mcq: expected 2 inline answers, got ${mcq.stats.inlineAnswers}`);
check(mcq.stats.keyTableAnswers === 2, `mcq: expected 2 key-table answers, got ${mcq.stats.keyTableAnswers}`);

const quizReview = buildQuizReview(mcq);
check(quizReview.rows.length === 4, `quiz review: expected 4 rows, got ${quizReview.rows.length}`);
check(quizReview.stats.ready === 4, `quiz review: expected 4 ready rows, got ${quizReview.stats.ready}`);
check(quizReview.stats.missingAnswers === 0, `quiz review: expected 0 missing answers, got ${quizReview.stats.missingAnswers}`);

// A row without a key is not importable until the admin sets one.
const noKey = parseMcqText([
  ["1. Stem with no key", "A. one", "B. two", "C. three"].join("\n"),
]);
const noKeyReview = buildQuizReview(noKey);
check(noKeyReview.stats.ready === 0, "quiz review: a row without an answer must not be ready");
check(noKeyReview.stats.missingAnswers === 1, "quiz review: missing answer not counted");
check(noKeyReview.rows[0].warnings.length === 1, "quiz review: the parser warning was not attached to its row");
noKeyReview.rows[0].correct = 2;
check(rowReady("quiz", noKeyReview.rows[0]), "quiz review: setting the key must make the row ready");

// Dropping a row removes it from the body but keeps it visible in the review.
const dropped = buildQuizReview(mcq);
dropped.rows[1].dropped = true;
check(readyRows("quiz", dropped.rows).length === 3, "quiz review: dropping a row must leave 3");
const quizBody = JSON.parse(buildPackBody("quiz", dropped.rows)) as { questions: unknown[] };
check(quizBody.questions.length === 3, `quiz body: expected 3 questions, got ${quizBody.questions.length}`);
const firstQuestion = quizBody.questions[0] as Record<string, unknown>;
check(typeof firstQuestion.id === "string", "quiz body: question id missing");
check(Array.isArray(firstQuestion.options) && (firstQuestion.options as string[]).length === 3, "quiz body: options missing");
check(typeof firstQuestion.correct === "number", "quiz body: correct index missing");
check(typeof firstQuestion.explanation === "string", "quiz body: explanation missing");

// ── 2. Written: marks annotations and a marking scheme ──────────────────────
const writtenPage = [
  "1. Describe the management of acute asthma. (10 marks)",
  "Marking scheme:",
  "- Oxygen to keep saturations above 94% (2 marks)",
  "- Nebulised salbutamol (3 marks)",
  "- Systemic corticosteroids (3 marks)",
  "- Escalate to ITU if no response (2 marks)",
  "2. List the causes of a raised JVP. (5 marks)",
];

const written = parseWrittenText([writtenPage.join("\n")]);
check(written.prompts.length === 2, `written: expected 2 prompts, got ${written.prompts.length}`);
check(written.stats.withRubric === 1, `written: expected 1 rubric, got ${written.stats.withRubric}`);

const writtenReview = buildWrittenReview(written);
check(writtenReview.rows.length === 2, "written review: expected 2 rows");
check(writtenReview.stats.ready === 2, `written review: expected 2 ready rows, got ${writtenReview.stats.ready}`);
const writtenBody = JSON.parse(buildPackBody("written", writtenReview.rows)) as {
  prompts: Array<{ prompt: string; rubric: Array<{ criterion: string; points: number }>; modelAnswer?: string }>;
};
check(writtenBody.prompts.length === 2, "written body: expected 2 prompts");
check(
  writtenBody.prompts[0].rubric.every((row) => typeof row.points === "number" && row.criterion.length > 0),
  "written body: rubric rows must carry criterion + points",
);
check(
  writtenBody.prompts[0].rubric.reduce((sum, row) => sum + row.points, 0) === 10,
  "written body: rubric points must add up to the printed marks",
);

// ── 3. Titles ───────────────────────────────────────────────────────────────
check(packTitleFromFile("cardio_midterm_2025.pdf") === "cardio midterm 2025", "title: extension not stripped");
check(packTitleFromFile(".pdf") === "Imported PDF", "title: empty name must fall back");

// ── 4. Language suggestion ──────────────────────────────────────────────────
check(
  suggestLanguage([
    "Cardiology midterm examination: which coronary artery supplies the inferior wall of the heart? A. LAD B. RCA",
    "ما هو التشخيص؟",
  ]) === "en",
  "language: a mostly-English paper must stay en",
);
check(
  suggestLanguage(["ما هو التشخيص الأكثر احتمالاً؟", "اشرح آلية قصور القلب الاحتقاني"] ) === "ar",
  "language: a mostly-Arabic paper must be ar",
);

// ── 5. Optional: a real PDF on disk (extraction runs here too) ──────────────
async function extractRealPdfs(paths: string[]) {
  if (!paths.length) return;
  const { extractPdfPages } = await import("../src/lib/osler/pdf-import/pdf-text");
  for (const path of paths) {
    try {
      const result = await extractPdfPages(new Uint8Array(readFileSync(path)), 200);
      const parsed = parseMcqText(result.pages);
      console.log(
        `${path}: pages=${result.pageCount} scanned=${result.likelyScanned} chars=${result.pages.join("").length} ` +
          `questions=${parsed.questions.length} warnings=${result.warnings.length + parsed.warnings.length}`,
      );
    } catch (err) {
      // A refusal is a real answer (encrypted, scanned, not a PDF), not a test
      // failure — print the code so the operator sees why.
      const code = err instanceof Error && "code" in err ? String((err as { code?: string }).code) : "error";
      console.log(`${path}: refused (${code}) ${(err as Error).message}`);
    }
  }
}

async function main() {
  await extractRealPdfs(process.argv.slice(2));
  if (failures.length) {
    console.error(`pdf-import smoke: ${failures.length} failure(s)`);
    for (const message of failures) console.error(`  - ${message}`);
    process.exit(1);
  }
  console.log("pdf-import smoke: OK (4 mcq, 2 written, review + body mapping)");
}

void main();
