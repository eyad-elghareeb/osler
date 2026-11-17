import { describe, it, expect } from "vitest";
import { capEdits, collectQuestions, diffPublishedBodies } from "../content-edit-events";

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
  it("is silent on a first publish", async () => {
    expect(await diffPublishedBodies(null, pack([{ id: "q1" }]))).toBeNull();
  });

  it("is silent on a byte-identical re-publish", async () => {
    const body = pack([{ id: "q1", question: "Stem", correct: 0 }]);
    expect(await diffPublishedBodies(body, body)).toBeNull();
  });

  it("reports only the changed field of an existing question", async () => {
    const before = pack([{ id: "q1", question: "Stem", options: ["A", "B"], correct: 0, explanation: "old" }]);
    const after = pack([{ id: "q1", question: "Stem", options: ["A", "B"], correct: 0, explanation: "new" }]);
    const edits = await diffPublishedBodies(before, after);
    expect(edits).toHaveLength(1);
    expect(edits![0].qid).toBe("q1");
    expect(edits![0].changes).toEqual([
      { field: "explanation", before: "old", after: "new" },
    ]);
  });

  it("catches an answer-key correction", async () => {
    const before = pack([{ id: "q1", question: "Stem", correct: 0 }]);
    const after = pack([{ id: "q1", question: "Stem", correct: 1 }]);
    const edits = await diffPublishedBodies(before, after);
    expect(edits![0].changes.map((c) => c.field)).toContain("correct");
  });

  it("ignores newly added questions (no one could have solved them)", async () => {
    const before = pack([{ id: "q1", question: "Stem" }]);
    const after = pack([{ id: "q1", question: "Stem" }, { id: "q2", question: "New" }]);
    expect(await diffPublishedBodies(before, after)).toBeNull();
  });

  it("emits an 'other' change when an unlisted field changes", async () => {
    const before = pack([{ id: "q1", question: "Stem", tags: ["old"] }]);
    const after = pack([{ id: "q1", question: "Stem", tags: ["new"] }]);
    const edits = await diffPublishedBodies(before, after);
    expect(edits![0].changes).toEqual([{ field: "other", before: "", after: "" }]);
  });

  it("reports every changed question and caps only the stored payload", async () => {
    const before = pack(Array.from({ length: 25 }, (_, i) => ({ id: `q${i}`, question: "Stem", explanation: "old" })));
    const after = pack(Array.from({ length: 25 }, (_, i) => ({ id: `q${i}`, question: "Stem", explanation: i === 0 ? "old" : "new" })));
    const edits = await diffPublishedBodies(before, after);
    expect(edits).toHaveLength(24);
    const capped = capEdits(edits!);
    expect(capped).toHaveLength(24);
    expect(capped[0].changes[0].field).toBe("explanation");
    expect(capped[20].changes[0].field).toBe("other");
  });
});
