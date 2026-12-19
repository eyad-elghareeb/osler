import { describe, expect, it } from "vitest";
import {
  ANALYSIS_THRESHOLDS,
  buildDecisionRequest,
  deterministicChecks,
  estimateRun,
  judgeAnswers,
  similarity,
  type AnalysisQuestion,
} from "../qbank-analysis";

/* The analysis feature's whole value rests on three rules, so they are pinned
 * here: the answer-key flag needs a margin (a low-confidence agreement with the
 * key is a hard question, not a defect), every reason is composed in code, and
 * the pre-run estimate is arithmetic on the item count rather than a guess at
 * what the model will do. */

const q = (over: Partial<AnalysisQuestion> = {}): AnalysisQuestion => ({
  id: "q1",
  stem: "A patient with anaphylaxis arrives. What is the first-line treatment?",
  options: ["1 mg IM epinephrine", "IV hydrocortisone", "IV chlorpheniramine", "Nebulised salbutamol", "None of the above"],
  correct: [0],
  explanation: "Adrenaline 0.5 mg IM is first line.",
  chapter: "Block 1",
  tags: ["Family Practice Approach"],
  ...over,
});

describe("answer-key judging", () => {
  it("flags only when the model prefers another option by the margin", () => {
    const flags = judgeAnswers(
      { answer_key: { type: "choice", choice: "E", probabilities: { A: 0.09, B: 0.01, C: 0.0, D: 0.0, E: 0.9 }, confidence: 0.9 } },
      q(),
    );
    const key = flags.find((f) => f.code === "answer_key");
    expect(key).toBeTruthy();
    expect(key!.margin).toBeCloseTo(0.81, 5);
    expect(key!.reason).toContain("model prefers E (0.90) over the keyed A (0.09)");
  });

  it("does not flag a hard question where the model still keeps the key", () => {
    const flags = judgeAnswers(
      { answer_key: { type: "choice", choice: "A", probabilities: { A: 0.41, B: 0.3, C: 0.2, D: 0.05, E: 0.04 }, confidence: 0.41 } },
      q(),
    );
    expect(flags.find((f) => f.code === "answer_key")).toBeUndefined();
  });

  it("does not flag a preference inside the margin", () => {
    const flags = judgeAnswers(
      { answer_key: { type: "choice", choice: "E", probabilities: { A: 0.4, E: 0.45 }, confidence: 0.45 } },
      q(),
    );
    expect(flags.find((f) => f.code === "answer_key")).toBeUndefined();
  });
});

describe("other classes", () => {
  it("flags a misfiled question below the misfit threshold and names the group", () => {
    const flags = judgeAnswers({ lecture_fit: { type: "noul", noul: 0.07 } }, q());
    const f = flags.find((x) => x.code === "lecture_misfit")!;
    expect(f.reason).toContain("Block 1");
    expect(f.probability).toBeCloseTo(0.93, 5);
  });

  it("flags a duplicate only above the duplicate threshold", () => {
    expect(judgeAnswers({ duplicate_of: { type: "choice", choice: "q2", probabilities: { q2: 0.9, none: 0.1 } } }, q())).toHaveLength(1);
    expect(judgeAnswers({ duplicate_of: { type: "choice", choice: "q2", probabilities: { q2: 0.4, none: 0.6 } } }, q())).toHaveLength(0);
  });

  it("finds a missing explanation and duplicate option text without a model", () => {
    const codes = deterministicChecks(q({ explanation: "", options: ["A", "A", "B"] }), []).map((f) => f.code);
    expect(codes).toContain("no_explanation");
    expect(codes).toContain("duplicate_option");
  });

  it("measures trigram overlap the same way the editor does", () => {
    expect(similarity("The same stem here", "The same stem here")).toBe(1);
    expect(similarity("The same stem here", "A completely different sentence")).toBeLessThan(0.3);
  });
});

describe("request shape", () => {
  it("asks four closed questions in one request and never asks for text", () => {
    const body = buildDecisionRequest(q(), [q({ id: "q2", stem: "Another stem" })], "Family Medicine", "Block 1") as any;
    expect(Object.keys(body.questions).sort()).toEqual(["answer_key", "duplicate_of", "lecture_fit", "stem_defect"]);
    expect(body.model).toBe("gemini-decision-2");
    for (const question of Object.values(body.questions) as any[]) {
      expect(["noul", "choice"]).toContain(question.type);
      expect(typeof question.instructions).toBe("string");
    }
  });

  it("omits the duplicate question when there is nothing to compare against", () => {
    const body = buildDecisionRequest(q(), [], "Family Medicine", "Block 1") as any;
    expect(body.questions.duplicate_of).toBeUndefined();
  });
});

describe("cost shown before a run", () => {
  it("is arithmetic on the item count", () => {
    expect(estimateRun(1861)).toEqual({ itemTotal: 1861, estTokens: 1991270, estUsd: 0.1991 });
    expect(estimateRun(0).estUsd).toBe(0);
  });

  it("keeps the answer-key margin where the design says it is", () => {
    expect(ANALYSIS_THRESHOLDS.answerKeyMargin).toBe(0.25);
  });
});
