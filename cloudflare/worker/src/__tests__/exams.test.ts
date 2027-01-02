import { describe, it, expect } from "vitest";
import {
  parseExamPack,
  gradeAttempt,
  applyWrittenGrades,
  csvEscape,
  csvResponse,
  mintExamAssetTicket,
  verifyExamAssetTicket,
  seededOrder,
  buildOptionOrder,
  parseOptionOrder,
  displayOptions,
  toDisplayIndex,
  hasExamCohortAccess,
  normalizeGradingImport,
  type ExamItem,
  type ExamVerdictItem,
} from "../exams";

const SECRETS = { JWT_SECRET: "test-secret", DB: {} as D1Database } as unknown as Parameters<typeof mintExamAssetTicket>[0];

/* ── Pack fixtures ─────────────────────────────────────────────────────── */

function mcq(id: string, correct = 0, extra: Partial<ExamItem> = {}): Record<string, unknown> {
  return { id, question: `Q ${id}`, options: ["A", "B", "C"], correct, explanation: "exp", tags: ["leak"], ...extra };
}

const MIXED_PACK_BODY = JSON.stringify({
  type: "exam",
  questions: [mcq("q1", 1), mcq("q2", 0, { explanationImages: [{ src: "x.svg" }] }), mcq("q3", 2)],
  emqs: [
    {
      id: "set-1",
      theme: "Causes of chest pain",
      options: ["MI", "PE", "Pericarditis", "GERD", "Costochondritis"],
      stems: [
        { id: "e1", question: "Stem 1", correct: 0, explanation: "exp" },
        { id: "e2", question: "Stem 2", correct: 3 },
      ],
    },
  ],
  passages: [
    {
      id: "p1",
      content: "A 58-year-old man presents with crushing chest pain…",
      questions: [{ id: "pq1", question: "Next best step?", options: ["ECG", "CXR", "MRI"], correct: 0 }],
    },
  ],
  prompts: [
    {
      id: "w1",
      prompt: "Explain the pathophysiology of STEMIs.",
      modelAnswer: "Plaque rupture → thrombus → transmural ischemia.",
      rubric: ["mentions plaque rupture", "mentions transmural ischemia"],
      wordLimit: 200,
    },
    { id: "w2", prompt: "List three red flags.", rubric: ["three flags"] },
  ],
});

const MIXED_PACK = parseExamPack(MIXED_PACK_BODY)!;

describe("exam cohort access", () => {
  it("keeps legacy null users and exams together in the default cohort", () => {
    expect(hasExamCohortAccess({ cohort_id: null }, { cohort_id: null })).toBe(true);
    expect(hasExamCohortAccess({ cohort_id: "" }, { cohort_id: undefined })).toBe(true);
  });

  it("does not show a legacy null-cohort exam to a named-cohort student", () => {
    expect(hasExamCohortAccess({ cohort_id: null }, { cohort_id: "cohort-a" })).toBe(false);
    expect(hasExamCohortAccess({ cohort_id: "cohort-a" }, { cohort_id: null })).toBe(false);
    expect(hasExamCohortAccess({ cohort_id: "cohort-a" }, { cohort_id: "cohort-a" })).toBe(true);
  });
});

describe("exam pack parsing (mixed types)", () => {
  it("flattens MCQs, EMQ stems, passage questions and written prompts", () => {
    expect(MIXED_PACK).not.toBeNull();
    const byId = new Map(MIXED_PACK.map((i) => [i.id, i]));
    expect(byId.get("q1")?.type).toBe("mcq");
    expect(byId.get("e1")?.type).toBe("emq");
    expect(byId.get("e1")?.emq).toMatchObject({ setId: "set-1", index: 0, total: 2 });
    expect(byId.get("e1")?.options).toHaveLength(5);
    expect(byId.get("pq1")?.type).toBe("passage");
    expect(byId.get("pq1")?.passage?.content).toContain("58-year-old");
    expect(byId.get("w1")?.type).toBe("written");
    expect(byId.get("w1")?.modelAnswer).toContain("Plaque rupture");
    expect(MIXED_PACK).toHaveLength(8); // 3 MCQ + 2 EMQ stems + 1 passage + 2 written
  });

  it("rejects non-JSON, empty, or keyless bodies", () => {
    expect(parseExamPack(null)).toBeNull();
    expect(parseExamPack("not json")).toBeNull();
    expect(parseExamPack(JSON.stringify({ questions: [] }))).toBeNull();
    // every MCQ must have 2+ options and a correct index inside bounds
    expect(parseExamPack(JSON.stringify({ questions: [{ id: "x", options: ["only"], correct: 0 }] }))).toBeNull();
    expect(parseExamPack(JSON.stringify({ questions: [{ id: "x", options: ["a", "b"], correct: 5 }] }))).toBeNull();
  });

  it("drops auto-graded items whose answer key cannot name a displayed option", () => {
    // A fractional index is inside the numeric bounds but no integer answer
    // a student can send ever equals it, so the item would score zero for
    // everyone while still counting in the total.
    expect(parseExamPack(JSON.stringify({
      questions: [{ id: "frac", question: "Q?", options: ["a", "b", "c"], correct: 1.5 }],
    }))).toBeNull();
    expect(parseExamPack(JSON.stringify({
      passages: [{ id: "p", content: "Case", questions: [{ id: "pq", question: "Q?", options: ["a", "b"], correct: 0.5 }] }],
    }))).toBeNull();
    // Filtering a non-string EMQ option out of the shared list shifts every
    // later index, so `correct: 2` (authored as "B") would grade "C" as the
    // answer. The set is malformed as authored; drop its stems instead of
    // silently moving the key.
    expect(parseExamPack(JSON.stringify({
      emqs: [{ id: "s", theme: "t", options: ["A", null, "B", "C"], stems: [{ id: "e", question: "Q?", correct: 2 }] }],
    }))).toBeNull();
    // The same shape in a flat MCQ: a non-string option is not displayable
    // answer text, and keeping it leaves the key pointing at a blank choice.
    expect(parseExamPack(JSON.stringify({
      questions: [{ id: "blank", question: "Q?", options: ["a", 42, "c"], correct: 1 }],
    }))).toBeNull();
  });

  it("accepts a written-only or EMQ-only pack", () => {
    expect(parseExamPack(JSON.stringify({ prompts: [{ id: "w", prompt: "p", rubric: ["r"] }] }))?.length).toBe(1);
    expect(
      parseExamPack(JSON.stringify({ emqs: [{ id: "s", theme: "t", options: ["a", "b", "c", "d"], stems: [{ id: "e", question: "q", correct: 1 }, { id: "f", question: "q", correct: 0 }] }] }))?.length,
    ).toBe(2);
  });

  it("allowlists image fields so smuggled metadata never reaches students", () => {
    // validImages used to pass the authored object through opaque, and
    // sanitizeItem ships `images`/`exhibits` to students pre-release — an
    // imported pack whose image objects carry source-system metadata
    // (answer/explanation fields) would hand it to every attempt-holder.
    const pack = parseExamPack(JSON.stringify({
      questions: [{
        id: "q", question: "Q?", options: ["a", "b"], correct: 1,
        images: [{ src: "images/x.png", alt: "fig", caption: "cap", correct: 1, explanation: "b" }],
        exhibits: [{
          id: "ex", type: "image", src: "images/y.png",
          images: [{ src: "images/z.png", modelAnswer: "secret" }],
        }],
      }],
    }))!;
    expect(pack[0].images).toEqual([{ src: "images/x.png", alt: "fig", caption: "cap" }]);
    expect(JSON.stringify(pack[0].exhibits)).not.toContain("secret");
    expect(JSON.stringify(pack[0].images)).not.toContain("explanation");
  });

  it("drops duplicate item ids across kinds instead of corrupting the key", () => {
    const pack = parseExamPack(
      JSON.stringify({
        questions: [mcq("dup", 0)],
        prompts: [{ id: "dup", prompt: "written twin" }],
      }),
    )!;
    expect(pack).toHaveLength(1);
    expect(pack[0].type).toBe("mcq");
  });
});

describe("exam grading (server-side, mixed types)", () => {
  it("grades MCQ + EMQ + passage items; score is rounded to 0.1", () => {
    const verdict = gradeAttempt(MIXED_PACK, {
      q1: 1, q2: 0, /* q3 skipped */
      e1: 0, e2: 4,
      pq1: 0,
    });
    expect(verdict.total).toBe(8);
    expect(verdict.autoPoints).toBe(4); // q1, q2, e1, pq1
    expect(verdict.scorePercent).toBe(50);
    expect(verdict.results.find((r) => r.id === "q3")).toMatchObject({ chosen: null, correct: false });
    expect(verdict.results.find((r) => r.id === "e2")).toMatchObject({ chosen: 4, correct: false, answer: 3 });
  });

  it("holds written answers as pending until an admin grades them", () => {
    const verdict = gradeAttempt(MIXED_PACK, {
      q1: 1, q2: 0, q3: 2, e1: 0, e2: 3, pq1: 0,
      w1: "Plaque rupture causes transmural ischemia.",
      // w2 left unanswered
    });
    expect(verdict.writtenTotal).toBe(2);
    expect(verdict.writtenPending).toBe(1);
    const w1 = verdict.results.find((r) => r.id === "w1")!;
    expect(w1).toMatchObject({ type: "written", pending: true, score: null, chosen: "Plaque rupture causes transmural ischemia." });
    const w2 = verdict.results.find((r) => r.id === "w2")!;
    // An empty written answer settles itself at zero — no admin needed.
    expect(w2).toMatchObject({ pending: false, score: 0 });
    // 6 auto points + 0 written so far → provisional
    expect(verdict.points).toBe(6);
    expect(verdict.scorePercent).toBe(75);
  });

  it("an empty pack grades 0 without dividing by zero", () => {
    const verdict = gradeAttempt([], {});
    expect(verdict.scorePercent).toBe(0);
    expect(verdict.total).toBe(0);
  });
});

describe("manual written grading", () => {
  const base = gradeAttempt(MIXED_PACK, {
    q1: 1, q2: 0, q3: 2, e1: 0, e2: 3, pq1: 0,
    w1: "A reasonable essay.", w2: "Three red flags listed.",
  });

  it("applies grades, recomputes points, and reports what is still pending", () => {
    const { verdict, gradedIds } = applyWrittenGrades(base.results, {
      w1: { score: 80, feedback: "Good, but name the artery." },
      w2: { score: 100 },
    });
    expect(gradedIds).toEqual(["w1", "w2"]);
    expect(verdict.writtenPending).toBe(0);
    // 6 auto + 0.8 + 1.0 = 7.8 / 8 = 97.5
    expect(verdict.points).toBeCloseTo(7.8, 5);
    expect(verdict.scorePercent).toBe(97.5);
    const w1 = verdict.results.find((r) => r.id === "w1")!;
    expect(w1).toMatchObject({ pending: false, score: 0.8, feedback: "Good, but name the artery." });
  });

  it("partial grading leaves the rest pending", () => {
    const { verdict, gradedIds } = applyWrittenGrades(base.results, { w1: { score: 50 } });
    expect(gradedIds).toEqual(["w1"]);
    expect(verdict.writtenPending).toBe(1);
    expect(verdict.points).toBe(6.5);
  });

  it("clamps out-of-range scores and ignores non-written ids", () => {
    const { verdict, gradedIds } = applyWrittenGrades(base.results, {
      w1: { score: 400 },
      q1: { score: 100 },
    });
    expect(gradedIds).toEqual(["w1"]);
    expect(verdict.results.find((r) => r.id === "w1")?.score).toBe(1);
  });
});

describe("csv escaping", () => {
  it("quotes cells, doubles embedded quotes and normalizes newlines", () => {
    expect(csvEscape("plain")).toBe(`"plain"`);
    expect(csvEscape(`he said "hi"`)).toBe(`"he said ""hi"""`);
    expect(csvEscape("line1\r\nline2\rline3")).toBe('"line1\nline2\nline3"');
    expect(csvEscape(null)).toBe('""');
  });

  it("prepends exactly one leading UTF-8 BOM in csvResponse", async () => {
    const res = csvResponse(
      "https://example.test",
      { requestId: "req-1" },
      "osler-written-grading.csv",
      `${csvEscape("attemptId")},${csvEscape("questionId")}`,
      1_700_000_000_000,
    );
    // Response.text() strips a leading BOM while UTF-8 decoding, so assert
    // on the raw bytes: exactly one EF BB BF, never two.
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect([...bytes.slice(3, 6)]).not.toEqual([0xef, 0xbb, 0xbf]);
  });
});

describe("deterministic shuffle", () => {
  it("is stable per seed and a permutation of the ids", () => {
    const ids = MIXED_PACK.map((i) => i.id);
    const a = seededOrder(ids, "attempt-1");
    const b = seededOrder(ids, "attempt-1");
    expect(a).toEqual(b);
    expect([...a].sort()).toEqual([...ids].sort());
    expect(seededOrder(ids, "attempt-2")).not.toEqual(a);
  });
});

describe("option order (shuffled answer choices)", () => {
  it("permutes every auto-graded item and shares one permutation across an EMQ set", () => {
    const order = buildOptionOrder(MIXED_PACK, "attempt-1");
    // Written prompts have no options, so they never enter the permutation.
    expect(Object.keys(order).sort()).toEqual(["e1", "e2", "pq1", "q1", "q2", "q3"]);
    // The stems of one EMQ set share a single option list — one permutation.
    expect(order.e1).toEqual(order.e2);
    // Independent lists get independent permutations (never one shared one).
    expect(new Set(Object.values(order).map((p) => p.join(","))).size).toBeGreaterThan(1);
    for (const perm of Object.values(order)) {
      expect([...perm].sort((a, b) => a - b)).toEqual([...perm.keys()]);
    }
    // Stable per attempt id, different per attempt.
    expect(buildOptionOrder(MIXED_PACK, "attempt-1")).toEqual(order);
    const other = buildOptionOrder(MIXED_PACK, "attempt-2");
    expect(Object.keys(other)).toEqual(Object.keys(order));
    expect(Object.keys(order).some((id) => order[id].join() !== other[id].join())).toBe(true);
  });

  it("shows the options in display order and maps both ways without loss", () => {
    const order = buildOptionOrder(MIXED_PACK, "attempt-1");
    const item = MIXED_PACK.find((i) => i.id === "q1")!;
    const perm = order.q1;
    const display = displayOptions(item, order)!;
    expect(display).toHaveLength(item.options!.length);
    perm.forEach((original, d) => {
      expect(display[d]).toBe(item.options![original]);
      expect(toDisplayIndex(perm, original)).toBe(d);
    });
    // No permutation → the authored order stands.
    expect(displayOptions(item, null)).toEqual(item.options);
  });

  it("grades the answer the student picked after the options moved", () => {
    const order = buildOptionOrder(MIXED_PACK, "attempt-1");
    const item = MIXED_PACK.find((i) => i.id === "q1")!;
    const perm = order.q1;
    // Where the key landed on screen…
    const correctDisplay = perm.indexOf(item.correct!);
    // …and what the client sends back: the ORIGINAL index.
    const sent = perm[correctDisplay];
    const verdict = gradeAttempt(MIXED_PACK, { q1: sent });
    expect(verdict.results.find((r) => r.id === "q1")?.correct).toBe(true);
    expect(verdict.points).toBe(1);
    // A wrong pick still grades wrong.
    const wrong = perm.find((o) => o !== item.correct)!;
    expect(gradeAttempt(MIXED_PACK, { q1: wrong }).results.find((r) => r.id === "q1")?.correct).toBe(false);
  });

  it("parses a stored permutation and rejects anything else", () => {
    expect(parseOptionOrder(JSON.stringify({ q1: [2, 0, 1] }))).toEqual({ q1: [2, 0, 1] });
    expect(parseOptionOrder("not json")).toBeNull();
    expect(parseOptionOrder("[]")).toBeNull();
    expect(parseOptionOrder(JSON.stringify({ q1: "nope" }))).toBeNull();
    expect(parseOptionOrder(null)).toBeNull();
    expect(parseOptionOrder(undefined)).toBeNull();
  });

  it("drops a permutation that no longer matches the item's option count", () => {
    const order = buildOptionOrder(MIXED_PACK, "attempt-1");
    // The pack was edited mid-attempt: one option went away, so the stored
    // permutation no longer lines up with the option list. Applying it would
    // shift the options and grade the attempt against the wrong key.
    const edited = MIXED_PACK.map((i) => (i.id === "q1" ? { ...i, options: (i.options ?? []).slice(0, 2) } : i));
    const item = edited.find((i) => i.id === "q1")!;
    expect(order.q1).toHaveLength(3);
    expect(displayOptions(item, order)).toEqual(item.options);
  });
});

describe("exam asset tickets", () => {
  it("mints and verifies back to the same exam, user and attempt", async () => {
    const ticket = await mintExamAssetTicket(SECRETS, "exam-1", "user-1", Date.now() + 60_000, "attempt-1");
    expect(await verifyExamAssetTicket(SECRETS, ticket, "exam-1")).toEqual({ userId: "user-1", attemptId: "attempt-1" });
  });

  it("is bound to its exam and rejects other exams", async () => {
    const ticket = await mintExamAssetTicket(SECRETS, "exam-1", "user-1", Date.now() + 60_000, "attempt-1");
    expect(await verifyExamAssetTicket(SECRETS, ticket, "exam-2")).toBeNull();
  });

  it("rejects expiry, tampering, and junk shapes", async () => {
    expect(await verifyExamAssetTicket(SECRETS, "junk", "exam-1")).toBeNull();
    expect(await verifyExamAssetTicket(SECRETS, "a.b.c", "exam-1")).toBeNull();
    const expired = await mintExamAssetTicket(SECRETS, "exam-1", "user-1", Date.now() - 1_000, "attempt-1");
    expect(await verifyExamAssetTicket(SECRETS, expired, "exam-1")).toBeNull();
    const signedElsewhere = await mintExamAssetTicket({ JWT_SECRET: "other" } as unknown as Parameters<typeof mintExamAssetTicket>[0], "exam-1", "user-1", Date.now() + 60_000, "attempt-1");
    expect(await verifyExamAssetTicket(SECRETS, signedElsewhere, "exam-1")).toBeNull();
  });
});

/* ── Shape guards the sanitizer contract relies on ─────────────────────── */

describe("answer-key hygiene", () => {
  it("keeps the key material on parsed items only where grading needs it", () => {
    // Auto-graded items carry the answer index; written items carry the
    // model answer + rubric for the ADMIN grading queue. The student-facing
    // sanitizer (sanitizeItem) is private by design — these fields existing
    // on the parsed item is exactly what the server grades against.
    const byId = new Map(MIXED_PACK.map((i) => [i.id, i]));
    expect(byId.get("q1")?.correct).toBe(1);
    expect(byId.get("e2")?.correct).toBe(3);
    expect(byId.get("pq1")?.correct).toBe(0);
    expect(byId.get("w1")?.modelAnswer).toBeTypeOf("string");
    expect(byId.get("w1")?.rubric).toHaveLength(2);
  });

  it("verdict items never embed the model answer or rubric", () => {
    const verdict = gradeAttempt(MIXED_PACK, { w1: "essay" });
    const serialized = JSON.stringify(verdict.results satisfies ExamVerdictItem[]);
    expect(serialized).not.toContain("Plaque rupture");
    expect(serialized).not.toContain("mentions plaque");
    expect(serialized).not.toContain("explanation");
  });
});

/* ── Written grading import (LLM-assisted patch grading) ───────────────── */

describe("grading import normalization", () => {
  it("accepts {grades: [...]} and a bare array alike", () => {
    const wrapped = normalizeGradingImport({ grades: [{ attemptId: "a1", questionId: "w1", score: 80 }] });
    const bare = normalizeGradingImport([{ attemptId: "a1", questionId: "w1", score: 80 }]);
    expect(wrapped).toEqual(bare);
    expect(wrapped.grades).toHaveLength(1);
    expect(wrapped.invalid).toBe(0);
  });

  it("rejects junk shapes with an empty result, not a throw", () => {
    for (const junk of [null, undefined, 42, "grades", {}, { grades: "nope" }]) {
      expect(normalizeGradingImport(junk)).toEqual({ grades: [], invalid: 0 });
    }
  });

  it("counts invalid entries (bad ids, non-numeric scores, non-objects)", () => {
    const { grades, invalid } = normalizeGradingImport([
      { attemptId: "a1", questionId: "w1", score: 70 },
      { attemptId: "", questionId: "w1", score: 70 },
      { attemptId: "a2", questionId: "w1" },
      { attemptId: "a2", questionId: "w1", score: "ninety" },
      "junk",
      null,
      { attemptId: "a3", questionId: "w1", score: Number.NaN },
    ]);
    expect(grades).toHaveLength(1);
    expect(invalid).toBe(6);
  });

  it("keeps the LAST duplicate of an (attemptId, questionId) pair", () => {
    const { grades } = normalizeGradingImport([
      { attemptId: "a1", questionId: "w1", score: 20, feedback: "first" },
      { attemptId: "a1", questionId: "w1", score: 85, feedback: "second" },
      { attemptId: "a1", questionId: "w2", score: 50 },
    ]);
    expect(grades).toHaveLength(2);
    expect(grades.find((g) => g.questionId === "w1")?.score).toBe(85);
    expect(grades.find((g) => g.questionId === "w1")?.feedback).toBe("second");
  });

  it("refuses feedback over 2000 chars instead of clipping, keeps optional feedback absent", () => {
    const { grades, invalid } = normalizeGradingImport([
      { attemptId: "a1", questionId: "w1", score: 90, feedback: "x".repeat(3000) },
      { attemptId: "a1", questionId: "w2", score: 90, feedback: "   " },
    ]);
    expect(grades).toHaveLength(1);
    expect(invalid).toBe(1);
    expect(grades[0].feedback).toBeUndefined();
  });

  it("truncates past the hard cap and reports the dropped tail as invalid", () => {
    const many = Array.from({ length: 5010 }, (_, i) => ({ attemptId: `a${Math.floor(i / 5)}`, questionId: `w${i % 5}`, score: i % 101 }));
    const { grades, invalid } = normalizeGradingImport({ grades: many });
    expect(grades).toHaveLength(5000);
    expect(invalid).toBe(10);
  });
});
