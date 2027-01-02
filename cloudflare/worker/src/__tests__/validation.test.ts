import { describe, it, expect } from "vitest";
import { validateContent } from "../content-validation";

// Pure function tests — these don't need Cloudflare runtime
// The validators are imported, not mirrored: the mirror that used to sit here
// had already drifted from the shipped ones (it capped a password at 128
// characters where the Worker allows 200), so it was asserting a contract
// nothing enforced.
import { validEmail, validPassword, validUsername } from "../request-helpers";
function escapeLike(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}
function validate(obj: any, rules: { field: string; type: string; required?: boolean; min?: number; max?: number }[]): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const rule of rules) {
    const val = obj[rule.field];
    if (rule.required && (val === undefined || val === null || val === "")) {
      errors.push(`${rule.field} is required`);
      continue;
    }
    if (val !== undefined && val !== null && val !== "") {
      if (rule.type === "string" && typeof val !== "string") errors.push(`${rule.field} must be a string`);
      if (rule.min !== undefined && typeof val === "string" && val.length < rule.min) errors.push(`${rule.field} must be at least ${rule.min} characters`);
      if (rule.max !== undefined && typeof val === "string" && val.length > rule.max) errors.push(`${rule.field} must be at most ${rule.max} characters`);
    }
  }
  return { valid: errors.length === 0, errors };
}
describe("validUsername", () => {
  it("accepts valid usernames", () => {
    expect(validUsername("john_doe")).toBe(true);
    expect(validUsername("user123")).toBe(true);
    expect(validUsername("a-b.c")).toBe(true);
  });
  it("rejects too short", () => {
    expect(validUsername("ab")).toBe(false);
  });
  it("rejects invalid characters", () => {
    expect(validUsername("user name")).toBe(false);
    expect(validUsername("user!name")).toBe(false);
  });
  it("rejects non-strings", () => {
    expect(validUsername(123)).toBe(false);
    expect(validUsername(null)).toBe(false);
  });
});

describe("validEmail", () => {
  it("accepts valid emails", () => {
    expect(validEmail("test@example.com")).toBe(true);
    expect(validEmail("a.b@c.co")).toBe(true);
  });
  it("accepts null/empty (optional)", () => {
    expect(validEmail(null)).toBe(true);
    expect(validEmail("")).toBe(true);
  });
  it("rejects invalid", () => {
    expect(validEmail("notanemail")).toBe(false);
    expect(validEmail("@b.com")).toBe(false);
  });
});

describe("validPassword", () => {
  it("accepts valid passwords (8+ chars, 2+ classes)", () => {
    expect(validPassword("password1")).toBe(true);
    expect(validPassword("Password!")).toBe(true);
    expect(validPassword("abc123XYZ")).toBe(true);
  });
  it("rejects too short", () => {
    expect(validPassword("Ab1")).toBe(false);
  });
  it("rejects single-class", () => {
    expect(validPassword("abcdefgh")).toBe(false);
    expect(validPassword("12345678")).toBe(false);
  });
});

describe("escapeLike", () => {
  it("escapes SQL LIKE special chars", () => {
    expect(escapeLike("100%")).toBe("100\\%");
    expect(escapeLike("foo_bar")).toBe("foo\\_bar");
    expect(escapeLike("test\\")).toBe("test\\\\");
  });
});

describe("validate helper", () => {
  it("returns valid for matching rules", () => {
    const r = validate({ name: "hello" }, [{ field: "name", type: "string", required: true, min: 1, max: 10 }]);
    expect(r.valid).toBe(true);
  });
  it("returns errors for missing required", () => {
    const r = validate({}, [{ field: "name", type: "string", required: true }]);
    expect(r.valid).toBe(false);
    expect(r.errors).toContain("name is required");
  });
});

describe("validateContent", () => {
  it("validates a quiz correctly", () => {
    const good = { questions: [{ id: "q1", question: "What?", options: ["A", "B"], correct: 0 }] };
    expect(validateContent("quiz", good)).toEqual([]);
    const bad = { questions: [{ id: "q1", question: "", options: ["A"], correct: -1 }] };
    const errs = validateContent("quiz", bad);
    expect(errs.length).toBeGreaterThan(0);
  });
  it("validates flashcards", () => {
    const good = { cards: [{ id: "c1", front: "Q", back: "A" }] };
    expect(validateContent("flashcard", good)).toEqual([]);
    const bad = { cards: [{ id: "c1", front: "", back: "" }] };
    expect(validateContent("flashcard", bad).length).toBeGreaterThan(0);
  });
  it("rejects non-object", () => {
    expect(validateContent("quiz", null)).toEqual(["Content must be a JSON object"]);
  });
  it("returns empty for library (no schema)", () => {
    expect(validateContent("library", {})).toEqual([]);
  });
  it("validates mixed packs", () => {
    const good = {
      questions: [{ id: "q1" }],
      prompts: [{ id: "w1", prompt: "Explain." }],
    };
    expect(validateContent("mixed", good)).toEqual([]);
    expect(validateContent("mixed", {}).length).toBeGreaterThan(0);
    expect(validateContent("mixed", { questions: [{ id: "q1" }] }).length).toBeGreaterThan(0);
  });
  it("validates EMQ sets in quiz packs", () => {
    const good = {
      emqs: [
        {
          id: "emq-1",
          theme: "Chest pain",
          options: ["A", "B", "C", "D", "E", "F"],
          stems: [
            { id: "s1", question: "Stem one?", correct: 0 },
            { id: "s2", question: "Stem two?", correct: 3 },
          ],
        },
      ],
    };
    expect(validateContent("quiz", good)).toEqual([]);
    expect(validateContent("quiz", { questions: [], emqs: [] }).length).toBeGreaterThan(0);
    const bad = {
      emqs: [{ id: "emq-1", theme: "", options: ["A", "B"], stems: [{ id: "s1", question: "", correct: 9 }] }],
    };
    expect(validateContent("quiz", bad).length).toBeGreaterThan(0);
  });
  it("rejects duplicate options and duplicate stem ids", () => {
    const dupOptions = {
      emqs: [
        {
          id: "emq-1",
          theme: "Chest pain",
          options: ["A", "B", "C", "a"],
          stems: [
            { id: "s1", question: "Stem one?", correct: 0 },
            { id: "s2", question: "Stem two?", correct: 1 },
          ],
        },
      ],
    };
    expect(validateContent("quiz", dupOptions)).toContain("emqs[0].options[3]: duplicate option");
    const dupStems = {
      emqs: [
        {
          id: "emq-1",
          theme: "Chest pain",
          options: ["A", "B", "C", "D"],
          stems: [
            { id: "s1", question: "Stem one?", correct: 0 },
            { id: "s1", question: "Stem two?", correct: 1 },
          ],
        },
      ],
    };
    expect(validateContent("quiz", dupStems)).toContain("emqs[0].stems[1]: duplicate stem id");
  });
  it("validates EMQ sets in bank packs", () => {
    const good = {
      emqs: [
        {
          id: "emq-1",
          theme: "Chest pain",
          options: ["A", "B", "C", "D"],
          stems: [
            { id: "s1", question: "Stem one?", correct: 0 },
            { id: "s2", question: "Stem two?", correct: 1 },
          ],
        },
      ],
    };
    expect(validateContent("bank", good)).toEqual([]);
    expect(validateContent("bank", {}).length).toBeGreaterThan(0);
  });
  it("counts EMQ sets as MCQ content in mixed packs", () => {
    const good = {
      emqs: [
        {
          id: "emq-1",
          theme: "Chest pain",
          options: ["A", "B", "C", "D"],
          stems: [
            { id: "s1", question: "Stem one?", correct: 0 },
            { id: "s2", question: "Stem two?", correct: 1 },
          ],
        },
      ],
      prompts: [{ id: "w1", prompt: "Explain." }],
    };
    expect(validateContent("mixed", good)).toEqual([]);
  });
  it("validates video source shapes, not prefixes", () => {
    const video = (source: any) => ({ videos: [{ id: "v1", title: "Lecture", source }] });
    expect(validateContent("video", video({ type: "youtube", id: "dQw4w9WgXcQ" }))).toEqual([]);
    expect(validateContent("video", video({ type: "youtube", id: "../../etc/pass" })).length).toBeGreaterThan(0);
    expect(validateContent("video", video({ type: "youtube", id: "abc?autoplay=0" })).length).toBeGreaterThan(0);
    expect(validateContent("video", video({ type: "mp4", url: "https://cdn.example.com/a.mp4?sig=1" }))).toEqual([]);
    expect(validateContent("video", video({ type: "mp4", url: "httpx://cdn.example.com/a.mp4" })).length).toBeGreaterThan(0);
    expect(validateContent("video", video({ type: "hls", url: "http:evil" })).length).toBeGreaterThan(0);
    expect(validateContent("video", video({ type: "mp4", url: " https://cdn.example.com/a.mp4" })).length).toBeGreaterThan(0);
  });
});
