import { describe, it, expect } from "vitest";
import { capEdits, collectQuestions, diffPublishedBodies, WILDCARD_QID } from "../content-edit-events";

const pack = (questions: any[]) => JSON.stringify({ questions });

describe("collectQuestions", () => {
  it("walks every engine's question arrays by stable id", () => {
    const body = JSON.stringify({
      questions: [{ id: "q1" }],
      passages: [{ id: "p1", questions: [{ id: "q2" }] }],
      emqs: [{ id: "e1", stems: [{ id: "s1" }] }],
      prompts: [{ id: "w1" }],
    });
    expect([...collectQuestions(body).keys()]).toEqual(["q1", "q2", "s1", "w1"]);
  });

  it("returns an empty map for non-JSON", () => {
    expect(collectQuestions("not json").size).toBe(0);
  });
});

describe("diffPublishedBodies", () => {
  it("is silent on a first publish", () => {
    expect(diffPublishedBodies(null, pack([{ id: "q1" }]))).toBeNull();
  });

  it("is silent on a byte-identical re-publish", () => {
    const body = pack([{ id: "q1", question: "Stem", correct: 0 }]);
    expect(diffPublishedBodies(body, body)).toBeNull();
  });

  it("reports only the changed field of an existing question", () => {
    const before = pack([{ id: "q1", question: "Stem", options: ["A", "B"], correct: 0, explanation: "old" }]);
    const after = pack([{ id: "q1", question: "Stem", options: ["A", "B"], correct: 0, explanation: "new" }]);
    const edits = diffPublishedBodies(before, after);
    expect(edits).toHaveLength(1);
    expect(edits![0].qid).toBe("q1");
    expect(edits![0].changes).toEqual([
      { field: "explanation", before: "old", after: "new" },
    ]);
  });

  it("catches an answer-key correction", () => {
    const before = pack([{ id: "q1", question: "Stem", correct: 0 }]);
    const after = pack([{ id: "q1", question: "Stem", correct: 1 }]);
    const edits = diffPublishedBodies(before, after);
    expect(edits![0].changes.map((c) => c.field)).toContain("correct");
  });

  it("ignores newly added questions (no one could have solved them)", () => {
    const before = pack([{ id: "q1", question: "Stem" }]);
    const after = pack([{ id: "q1", question: "Stem" }, { id: "q2", question: "New" }]);
    expect(diffPublishedBodies(before, after)).toBeNull();
  });

  it("ignores metadata-only edits instead of raising an opaque alert", () => {
    const before = pack([{ id: "q1", question: "Stem", tags: ["old"], difficulty: "easy" }]);
    const after = pack([{ id: "q1", question: "Stem", tags: ["new"], difficulty: "hard" }]);
    expect(diffPublishedBodies(before, after)).toBeNull();
  });

  it("ignores a key reorder / reformat of the same content", () => {
    const before = pack([{ id: "q1", question: "Stem", options: ["A", "B"], correct: 1 }]);
    const after = JSON.stringify({
      questions: [{ correct: 1, options: ["A", "B"], question: "Stem", id: "q1" }],
    });
    expect(diffPublishedBodies(before, after)).toBeNull();
  });

  it("catches an edited passage vignette for every sub-question", () => {
    const body = (content: string) => JSON.stringify({
      passages: [{ id: "p1", content, questions: [{ id: "q1", question: "Sub one" }, { id: "q2", question: "Sub two" }] }],
    });
    const edits = diffPublishedBodies(body("Old vignette"), body("Corrected vignette"));
    expect(edits?.map((e) => e.qid)).toEqual(["q1", "q2"]);
    expect(edits?.[0].changes[0]).toMatchObject({ field: "context", before: "Old vignette", after: "Corrected vignette" });
  });

  it("catches an edited EMQ option list", () => {
    const body = (options: string[]) => JSON.stringify({
      emqs: [{ id: "e1", theme: "Chest pain", options, stems: [{ id: "s1", question: "Scenario", correct: 0 }] }],
    });
    const edits = diffPublishedBodies(body(["A", "B"]), body(["A", "C"]));
    expect(edits).toHaveLength(1);
    expect(edits![0].changes.map((c) => c.field)).toContain("choices");
  });

  it("reports every changed question and caps only the stored payload", () => {
    const before = pack(Array.from({ length: 25 }, (_, i) => ({ id: `q${i}`, question: "Stem", explanation: "old" })));
    const after = pack(Array.from({ length: 25 }, (_, i) => ({ id: `q${i}`, question: "Stem", explanation: i === 0 ? "old" : "new" })));
    const edits = diffPublishedBodies(before, after);
    expect(edits).toHaveLength(24);
    const capped = capEdits(edits!);
    expect(capped).toHaveLength(24);
    expect(capped[0].changes[0].field).toBe("explanation");
    // Past the detail cap the entry keeps the id (so the student can still be
    // matched) but carries no diff to render.
    expect(capped[20]).toEqual({ qid: "q21", stem: "Stem", changes: [] });
  });

  it("renders the answer OPTION TEXT, not the raw numeric key", () => {
    const before = pack([{ id: "q1", question: "Stem", options: ["Pneumothorax", "Pulmonary embolism"], correct: 0 }]);
    const after = pack([{ id: "q1", question: "Stem", options: ["Pneumothorax", "Pulmonary embolism"], correct: 1 }]);
    const change = diffPublishedBodies(before, after)![0].changes.find((c) => c.field === "correct");
    expect(change).toEqual({
      field: "correct",
      before: "Pneumothorax",
      after: "Pulmonary embolism",
    });
  });

  it("renders structured fields as labelled text, never raw JSON", () => {
    const rubric = (points: number) => [{ id: "r1", criterion: "Identified the diagnosis", maxPoints: points }];
    const before = pack([{ id: "w1", prompt: "Outline the workup", rubric: rubric(5) }]);
    const after = pack([{ id: "w1", prompt: "Outline the workup", rubric: rubric(8) }]);
    const change = diffPublishedBodies(before, after)![0].changes[0];
    expect(change.field).toBe("rubric");
    expect(change.before).not.toContain("{");
    expect(change.after).not.toContain("{");
    expect(change.before).toContain("Criterion: Identified the diagnosis");
    expect(change.after).toContain("Max Points: 8");
  });

  it("strips rich-text markup from the displayed question text", () => {
    const before = pack([{ id: "q1", question: "What is <b>the diagnosis</b>? <img src=\"x.png\">" }]);
    const after = pack([{ id: "q1", question: "What is the diagnosis?" }]);
    const edit = diffPublishedBodies(before, after)![0];
    expect(edit.stem).toBe("What is the diagnosis?");
    expect(edit.changes[0].before).toBe("What is the diagnosis? [image]");
  });

  it("keeps bare comparison operators in clinical text", () => {
    const before = pack([{ id: "q1", question: "Give a dose < 5 mg and recheck > 10%." }]);
    const after = pack([{ id: "q1", question: "Give a dose < 5 mg and recheck > 20%." }]);
    const change = diffPublishedBodies(before, after)![0].changes[0];
    expect(change.before).toBe("Give a dose < 5 mg and recheck > 10%.");
    expect(change.after).toBe("Give a dose < 5 mg and recheck > 20%.");
  });

  it("names the option position when no option text is available", () => {
    const before = pack([{ id: "q1", question: "Stem", correct: 0 }]);
    const after = pack([{ id: "q1", question: "Stem", correct: 2 }]);
    const change = diffPublishedBodies(before, after)![0].changes[0];
    expect(change).toEqual({ field: "correct", before: "Option 1", after: "Option 3" });
  });

  it("adds a wildcard once the payload can no longer list every qid", () => {
    const edits = Array.from({ length: 260 }, (_, i) => ({
      qid: `q${i}`,
      stem: "Stem",
      changes: [{ field: "explanation" as const, before: "a", after: "b" }],
    }));
    const capped = capEdits(edits);
    expect(capped).toHaveLength(201);
    expect(capped[capped.length - 1].qid).toBe(WILDCARD_QID);
  });
});
