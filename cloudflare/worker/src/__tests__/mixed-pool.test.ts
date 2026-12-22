import { describe, it, expect } from "vitest";
import {
  rubricText,
  rubricLabel,
  contentToQuestions,
  countQuestions,
} from "../../../../src/lib/osler/qbank-pool";

/**
 * Object-shaped rubrics (`{ id, criterion, maxPoints }` — the published
 * house schema) once reached renderers typed as string[] and crashed the
 * written evaluation panel (`toLocaleLowerCase` on an object) and painted
 * `[object Object]` rows in the admin preview. Everything that touches a
 * rubric now normalizes through `rubricText` / `rubricItems` / `rubricLabel`,
 * preserving points so self-marking can weight each criterion.
 */

const mixedPack = {
  type: "mixed",
  questions: [
    {
      id: "m1",
      question: "Most likely diagnosis?",
      options: ["A", "B", "C", "D", "E"],
      correct: 1,
      explanation: "B.",
    },
  ],
  prompts: [
    {
      id: "wp1",
      prompt: "Outline the management of DKA.",
      rubric: [
        { id: "r1", criterion: "Two IV boluses of 0.9% saline", maxPoints: 2 },
        "Potassium replacement before insulin",
      ],
      modelAnswer: "Fluids, potassium, insulin.",
    },
  ],
};

describe("rubricText", () => {
  it("maps criterion objects and strings to display text", () => {
    expect(rubricText([{ criterion: "Fluid boluses" }, "K replacement"])).toEqual([
      "Fluid boluses",
      "K replacement",
    ]);
  });

  it("returns undefined for non-arrays and empty results", () => {
    expect(rubricText(undefined)).toBeUndefined();
    expect(rubricText("not an array")).toBeUndefined();
    expect(rubricText([{ noLabel: true }])).toBeUndefined();
  });

  it("accepts label/text alias keys", () => {
    expect(rubricText([{ label: "L" }, { text: "T" }])).toEqual(["L", "T"]);
  });
});

describe("rubricLabel", () => {
  it("extracts one item of either shape", () => {
    expect(rubricLabel("plain")).toBe("plain");
    expect(rubricLabel({ criterion: "c" })).toBe("c");
    expect(rubricLabel(3)).toBe("3");
  });
});

describe("contentToQuestions — mixed packs", () => {
  it("preserves rubric points while keeping every row renderable", () => {
    const pool = contentToQuestions(mixedPack, "uid-x", "Mixed test");
    const written = pool.filter((q) => q.rubric?.length);
    expect(written).toHaveLength(1);
    expect(written[0].rubric).toEqual([
      { criterion: "Two IV boluses of 0.9% saline", points: 2 },
      "Potassium replacement before insulin",
    ]);
    for (const item of written[0].rubric ?? []) {
      expect(typeof item === "string" || typeof item?.criterion === "string").toBe(true);
    }
  });

  it("keeps MCQ items untouched alongside written ones", () => {
    const pool = contentToQuestions(mixedPack, "uid-x", "Mixed test");
    expect(pool).toHaveLength(2);
    expect(pool[0].correct).toBe(1);
    expect(countQuestions(mixedPack as never)).toBe(2);
  });

  it("leaves the explanation empty rather than synthesising it from the rubric", () => {
    // This used to assert the opposite: that a missing explanation became
    // "Self-grading rubric:\n1. …". That synthesis printed the criteria twice on
    // the grading card - once as the rubric the student ticks, once as prose
    // under "Explanation" - which is what he reported. A generated explanation
    // is not an explanation, so the field stays empty and the card renders no
    // Explanation section. The original intent still holds in the part that
    // mattered: whatever is here must be text, never `[object Object]`.
    const pool = contentToQuestions(mixedPack, "uid-x", "Mixed test");
    const written = pool[1];
    expect(written.explanation).toBe("");
    expect(written.explanation).not.toContain("[object Object]");
    expect(written.rubric?.length).toBeGreaterThan(0);
  });
});
