#!/usr/bin/env node
/**
 * Exam attempts: `npm run test:exam-session`.
 *
 * An exam attempt is driven through the ordinary quiz engine, so these
 * converters are the only thing between the server's sanitized attempt
 * payload and what the student sees and submits:
 *
 *   payload -> ActiveExamState -> SessionData -> (autosave) -> ActiveExamState
 *                                       `-> answers posted to the worker
 *
 * Two mistakes here are unrecoverable for the student: losing an answer on the
 * autosave round-trip, and submitting the wrong option index. The worker
 * shuffles choices when the exam asks for it and stores answers in ORIGINAL
 * option order, while the session holds DISPLAY indexes, so the permutation
 * has to be applied exactly once on the way out (`examAnswersFromSession`).
 *
 * Pinned here: eligibility (`canStartExam`), the deadline + grace boundary the
 * worker uses (`attemptIsResumable`), the payload -> session mapping for every
 * question type, the autosave round-trip, the display -> original answer
 * mapping, and the ticket-authed asset URL rewriting exam images need.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

// `examAssetUrl` resolves the worker base through the build-time env var; set
// it (with a trailing slash, to prove it is trimmed) before the bundle loads.
process.env.NEXT_PUBLIC_CLOUD_API_URL = "https://api.osler.test/";

const OUT = "out/.exam-session.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/exams.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const {
  canStartExam,
  attemptIsResumable,
  EXAM_SUBMIT_GRACE_MS,
  examSessionQuestions,
  examSessionFromState,
  examSessionToState,
  examAnswersFromSession,
  examAssetUrl,
  examAssetRef,
  examRewriteAssetText,
} = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- canStartExam ---------------------------------------------------------
const exam = (over = {}) => ({
  id: "e1",
  title: "Exam",
  status: "active",
  availableFrom: null,
  availableUntil: null,
  attemptsPolicy: "unlimited",
  maxAttempts: null,
  myAttempts: 0,
  myActiveAttempt: null,
  ...over,
});
const NOW = 1_000_000;
eq(canStartExam(exam(), NOW), true, "open exam is startable");
eq(canStartExam(exam({ myActiveAttempt: { id: "a1" } }), NOW), false, "an active attempt blocks a new start");
eq(canStartExam(exam({ status: "draft" }), NOW), false, "non-active exam");
eq(canStartExam(exam({ availableFrom: NOW + 1 }), NOW), false, "before the window");
eq(canStartExam(exam({ availableFrom: NOW }), NOW), true, "at the window open");
eq(canStartExam(exam({ availableUntil: NOW }), NOW), true, "at the window close");
eq(canStartExam(exam({ availableUntil: NOW - 1 }), NOW), false, "after the window");
eq(canStartExam(exam({ attemptsPolicy: "single", myAttempts: 0 }), NOW), true, "single attempt, none used");
eq(canStartExam(exam({ attemptsPolicy: "single", myAttempts: 1 }), NOW), false, "single attempt, used");
eq(canStartExam(exam({ maxAttempts: 2, myAttempts: 1 }), NOW), true, "within maxAttempts");
eq(canStartExam(exam({ maxAttempts: 2, myAttempts: 2 }), NOW), false, "at maxAttempts");
eq(canStartExam(exam({ attemptsPolicy: "single", maxAttempts: 9, myAttempts: 0 }), NOW), true, "single policy wins over maxAttempts");

// --- attemptIsResumable: deadline + grace, in server time -----------------
const deadline = 1_000_000;
eq(attemptIsResumable(null, deadline), false, "no attempt");
eq(attemptIsResumable(undefined, deadline), false, "undefined attempt");
eq(attemptIsResumable({ deadlineAt: deadline }, deadline - 1), true, "before the deadline");
eq(attemptIsResumable({ deadlineAt: deadline }, deadline + EXAM_SUBMIT_GRACE_MS - 1), true, "inside the grace");
eq(attemptIsResumable({ deadlineAt: deadline }, deadline + EXAM_SUBMIT_GRACE_MS), false, "grace is exclusive");
eq(attemptIsResumable({ deadlineAt: deadline }, deadline + EXAM_SUBMIT_GRACE_MS - 1, 10), false, "clock skew closes the window early");

// --- examSessionQuestions: every question type ----------------------------
const assets = { assetBase: "/v1/exam-assets/abc/", assetTicket: "tk" };
const asset = (rel) => `https://api.osler.test/v1/exam-assets/abc/${rel}?t=tk`;
const payloadQuestions = [
  {
    id: "q1",
    question: "Stem ![](figures/a.png)",
    options: ["Alpha", "Beta"],
    images: ["fig1.png"],
    exhibits: [{ id: "e1", type: "document", title: "Chart", content: "see ![](x.png)" }],
  },
  { id: "q2", type: "written", question: "Write an answer", options: ["ignored"] },
  { id: "q3", type: "emq", question: "Pick one", options: ["1", "2"], emq: { setId: "set1", theme: "Theme", instruction: "Choose", index: 1, total: 3 } },
  { id: "q4", type: "passage", question: "After the passage", options: [], passage: { content: "Long case", images: ["p.png"] } },
];
const mapped = examSessionQuestions(payloadQuestions, assets);
eq(mapped.length, 4, "one session question per payload question");
eq(mapped[0].id, "q1", "id carried");
eq(mapped[0].stem, `Stem ![](${asset("figures/a.png")})`, "stem image rewritten");
eq(mapped[0].choices, ["Alpha", "Beta"], "choices carried");
eq(mapped[0].correct, -1, "correct answer is never known client-side");
eq(mapped[0].explanation, "", "no explanation on a sanitized payload");
eq(mapped[0].images, [{ src: asset("images/fig1.png") }], "bare image name gets the images/ prefix");
eq(mapped[0].exhibits[0].title, "Chart", "exhibit title carried");
eq(mapped[0].exhibits[0].content, `see ![](${asset("images/x.png")})`, "exhibit content rewritten");
eq(mapped[1].choices, [], "written question has no choices");
eq(mapped[1].examWritten, true, "written question is flagged");
eq(mapped[2].emqSetId, "set1", "emq set id");
eq(mapped[2].emqTheme, "Theme", "emq theme");
eq(mapped[2].emqInstruction, "Choose", "emq instruction");
eq([mapped[2].emqIndex, mapped[2].emqTotal], [1, 3], "emq position");
eq(mapped[3].stem, "Long case\n\nAfter the passage", "passage content is prefixed to the stem");
eq(mapped[3].images, [{ src: asset("images/p.png") }], "passage images replace the question images");
eq(mapped[0].exhibits[0].images, undefined, "an exhibit without images has none");

// --- the state the runner holds -------------------------------------------
const state = {
  examId: "e1",
  attemptId: "a1",
  title: "Midterm",
  language: "en",
  deadlineAt: 5_000_000,
  startedAt: 4_000_000,
  attemptNumber: 2,
  questions: [
    { id: "q1", question: "One", options: ["A", "B", "C"] },
    { id: "q2", type: "written", question: "Two", options: [] },
    { id: "q3", question: "Three", options: ["A", "B"] },
  ],
  assetBase: "/v1/exam-assets/abc/",
  assetTicket: "tk",
  clockSkewMs: 1_500,
  answers: { q1: 2, q2: "my essay", q3: undefined },
  flagged: { q2: true },
  currentIndex: 7,
  optionOrder: { q1: [2, 0, 1] },
};

// --- state -> session -----------------------------------------------------
const session = examSessionFromState(state);
eq(session.itemId, "e1", "session item id");
eq(session.mode, "timed", "session mode");
eq(session.engine, "quiz", "session engine");
eq(session.sessionId, "exam-a1", "session id is the attempt");
eq(session.answers, { 0: 2 }, "only answered questions get an entry");
eq(session.flagged, { 0: false, 1: true, 2: false }, "flags are per index");
eq(session.current, 2, "current index clamps to the last question");
eq(session.timeEndsAt, 5_000_000 + 1_500, "deadline is shifted into local time by the skew");
eq(session.writtenDrafts, { q2: { text: "my essay", rubricChecked: [], submitted: false } }, "written drafts restore");
eq(session.examOptionOrder, { q1: [2, 0, 1] }, "option order travels with the session");
eq(session.examAttempt, { examId: "e1", attemptId: "a1", deadlineAt: 5_000_000, clockSkewMs: 1_500 }, "attempt meta");

// --- session -> state (autosave) -----------------------------------------
const saved = examSessionToState({ ...session, answers: { 0: 2, 2: 1 }, writtenDrafts: { q2: { text: "edited essay", rubricChecked: [], submitted: false } }, current: 1 }, state);
eq(saved.answers, { q1: 2, q2: "edited essay", q3: 1 }, "autosave keeps display indexes and written text");
eq(saved.flagged, { q2: true }, "only flagged questions are recorded");
eq(saved.currentIndex, 1, "position is saved");
eq(saved.attemptId, "a1", "base state is carried through");
eq(saved.deadlineAt, 5_000_000, "the server deadline is never rewritten locally");

// --- the round trip a reload performs ------------------------------------
eq(examSessionToState(examSessionFromState(state), state).answers, { q1: 2, q2: "my essay" }, "reload round-trip loses nothing");

// --- answers on the wire: display -> original -----------------------------
eq(examAnswersFromSession(session), { q1: 1, q2: "my essay" }, "display index 2 maps back through [2,0,1] to original 1");
eq(examAnswersFromSession({ ...session, examOptionOrder: undefined }), { q1: 2, q2: "my essay" }, "no shuffle, index unchanged");
eq(
  examAnswersFromSession({ ...session, questions: [{ id: "q1", options: [] }], answers: { 0: 1 }, examOptionOrder: { q1: [0] } }),
  { q1: 1 },
  "a picked index the permutation does not cover falls back to the display index rather than dropping the answer",
);
eq(
  examAnswersFromSession({ ...session, questions: [{ id: "q2", examWritten: true, options: [] }], answers: {}, writtenDrafts: { q2: { text: "   ", rubricChecked: [], submitted: false } }, examOptionOrder: undefined }),
  {},
  "a whitespace-only written answer is not submitted",
);
eq(
  examAnswersFromSession({ ...session, questions: [{ id: "q2", examWritten: true, options: [] }], answers: {}, writtenDrafts: { q2: { text: "  kept  ", rubricChecked: [], submitted: false } }, examOptionOrder: undefined }),
  { q2: "  kept  " },
  "written text is submitted as typed",
);

// --- asset URLs: ticket-authed, encoded, and never double-prefixed --------
eq(examAssetUrl("a b.png", assets), asset("images/a%20b.png"), "bare name gets the images/ prefix and is encoded");
eq(examAssetUrl("figures/scan 1.png", assets), asset("figures/scan%201.png"), "nested path is encoded per segment");
eq(examAssetUrl("a.png?v=2#top", assets), asset("images/a.png"), "query and hash are replaced by the ticket");
eq(examAssetUrl("صور/x.png", assets), asset("%D8%B5%D9%88%D8%B1/x.png"), "non-latin path is encoded, nested paths keep their prefix");
for (const src of ["https://cdn.test/a.png", "//cdn.test/a.png", "data:image/png;base64,AAA", "blob:https://x/1", "/img/a.png", "mailto:a@b.test"]) {
  eq(examAssetUrl(src, assets), src, `absolute ref untouched ${src}`);
}
eq(examAssetUrl("a.png", { assetBase: assets.assetBase, assetTicket: "" }), "a.png", "no ticket, no rewrite");
eq(examAssetUrl("a.png", { assetBase: "", assetTicket: "tk" }), "a.png", "no asset base, no rewrite");
eq(examAssetRef("a.png", assets), asset("images/a.png"), "ref adds the images/ prefix");
eq(examAssetRef("images/a.png", assets), asset("images/a.png"), "ref never double-prefixes");
eq(examAssetRef("", assets), "", "empty ref");

// --- markdown / HTML image rewriting -------------------------------------
eq(examRewriteAssetText("![x](figures/a.png)", assets), `![x](${asset("figures/a.png")})`, "markdown image");
eq(examRewriteAssetText('![x](a.png "cap")', assets), `![x](${asset("images/a.png")} "cap")`, "markdown title is preserved");
eq(examRewriteAssetText("![x](<a b.png>)", assets), `![x](${asset("images/a%20b.png")})`, "angle-bracket destination");
eq(examRewriteAssetText("![x](https://cdn.test/a.png)", assets), "![x](https://cdn.test/a.png)", "absolute markdown image untouched");
eq(examRewriteAssetText('<img src="a.png">', assets), `<img src="${asset("images/a.png")}">`, "html double-quoted src");
eq(examRewriteAssetText("<img src='a.png'>", assets), `<img src='${asset("images/a.png")}'>`, "html single-quoted src keeps its quotes");
eq(examRewriteAssetText("<img alt=x src=a.png>", assets), `<img alt=x src=${asset("images/a.png")}>`, "html bare src");
eq(examRewriteAssetText("plain text, no images", assets), "plain text, no images", "text without images is untouched");

if (failures.length) {
  console.error(`test:exam-session - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:exam-session - ok");
