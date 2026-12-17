import { describe, expect, it } from "vitest";
import {
  DRY_RUN_ITEM_LIMIT,
  MAX_ERRORS_PER_ITEM,
  dryRunContent,
  dryRunVerdict,
  stagedKeyProblem,
  stagedRelative,
  type StagedFacts,
} from "../content-pipeline";

// The dry run is the check that runs before a publish touches student-facing
// content. Its job is to be honest: a file it calls publishable is one the
// publish path will move, and a file it calls blocked is one that path refuses.
// These tests hold both halves of that.

const isCategory = (c: string) => ["qbank", "flashcards", "library", "osce", "exams"].includes(c);

function facts(overrides: Partial<StagedFacts> = {}): StagedFacts {
  return {
    key: "content-staging/qbank/cardiology/q1.json",
    category: "qbank",
    dstKey: "content-files/qbank/cardiology/q1.json",
    exists: false,
    identical: false,
    missing: false,
    errors: [],
    ...overrides,
  };
}

describe("staged keys", () => {
  it("accepts a normal staged key", () => {
    expect(stagedKeyProblem("content-staging/qbank/x/q.json")).toBeNull();
    expect(stagedRelative("content-staging/qbank/x/q.json")).toBe("qbank/x/q.json");
  });

  it("refuses anything that is not a staged, traversal-free file", () => {
    for (const key of [
      "content-files/qbank/x/q.json",
      "content-staging/../secret",
      "content-staging/qbank\\x\\q.json",
      "content-staging/qbank/",
      "content-staging/qbank/.keep",
      "content-staging/",
      "",
    ]) {
      expect(stagedKeyProblem(key)).toBe("invalid_key");
      expect(stagedRelative(key)).toBeNull();
    }
  });
});

describe("what would change", () => {
  it("separates new, changed and already-published files", () => {
    const report = dryRunContent(
      [
        facts({ key: "content-staging/qbank/a/new.json", dstKey: "content-files/qbank/a/new.json" }),
        facts({ key: "content-staging/qbank/a/changed.json", dstKey: "content-files/qbank/a/changed.json", exists: true }),
        facts({ key: "content-staging/qbank/a/same.json", dstKey: "content-files/qbank/a/same.json", exists: true, identical: true }),
      ],
      isCategory,
    );
    expect(report.counts).toEqual({ total: 3, publishable: 3, blocked: 0, new: 1, changed: 1, unchanged: 1 });
    expect(report.items.map((i) => i.kind)).toEqual(["new", "changed", "unchanged"]);
    expect(report.categories).toEqual(["qbank"]);
  });

  it("counts a published file with an unknown etag as changed, not unchanged", () => {
    // An etag we could not compare must not hide a real change.
    const report = dryRunContent([facts({ exists: true, identical: false })], isCategory);
    expect(report.items[0].kind).toBe("changed");
  });

  it("names the categories a publish would touch, once each", () => {
    const report = dryRunContent(
      [
        facts({ key: "content-staging/qbank/a.json", dstKey: "content-files/qbank/a.json" }),
        facts({ key: "content-staging/qbank/b.json", dstKey: "content-files/qbank/b.json" }),
        facts({ key: "content-staging/library/c.json", dstKey: "content-files/library/c.json", category: "library" }),
        facts({ key: "content-staging/library/d.json", dstKey: "content-files/library/d.json", category: "library", exists: true, identical: true }),
      ],
      isCategory,
    );
    // An unchanged file does not touch its manifest.
    expect(report.categories).toEqual(["library", "qbank"]);
  });
});

describe("what would break", () => {
  it("blocks a file in a category the instance does not know", () => {
    const report = dryRunContent([facts({ key: "content-staging/nonsense/x.json", category: "nonsense", dstKey: "content-files/nonsense/x.json" })], isCategory);
    expect(report.counts.blocked).toBe(1);
    expect(report.items[0]).toMatchObject({ block: "unknown_category", kind: null });
    expect(report.blocks).toEqual(["unknown_category"]);
  });

  it("blocks invalid content and carries the sentences", () => {
    const errors = ["questions[0]: correct answer index required", "questions[1]: stem required"];
    const report = dryRunContent([facts({ errors })], isCategory);
    expect(report.items[0].block).toBe("invalid_content");
    expect(report.items[0].errors).toEqual(errors);
  });

  it("keeps only the first few errors per file", () => {
    const errors = Array.from({ length: 9 }, (_, i) => `e${i}`);
    const report = dryRunContent([facts({ errors })], isCategory);
    expect(report.items[0].errors).toHaveLength(MAX_ERRORS_PER_ITEM);
  });

  it("blocks a staged key with no object behind it", () => {
    const report = dryRunContent([facts({ missing: true })], isCategory);
    expect(report.items[0].block).toBe("missing_object");
  });

  it("never counts a blocked file as a change", () => {
    // "12 new" while three of them would be refused is the lie this prevents.
    const report = dryRunContent([facts(), facts({ key: "content-staging/nonsense/x.json", category: "nonsense" })], isCategory);
    expect(report.counts).toMatchObject({ total: 2, publishable: 1, blocked: 1, new: 1 });
  });

  it("reports every distinct block code once", () => {
    const report = dryRunContent(
      [
        facts({ key: "content-staging/nonsense/a.json", category: "nonsense" }),
        facts({ key: "content-staging/nonsense/b.json", category: "nonsense" }),
        facts({ errors: ["bad"] }),
        facts({ key: "elsewhere/x.json" }),
      ],
      isCategory,
    );
    expect(report.blocks.sort()).toEqual(["invalid_content", "invalid_key", "unknown_category"]);
  });
});

describe("the verdict", () => {
  it("says there is nothing to publish when nothing would move", () => {
    const report = dryRunContent([facts({ exists: true, identical: true })], isCategory);
    expect(dryRunVerdict(report)).toBe("nothing_to_publish");
  });

  it("says blocked only when every file is refused", () => {
    const report = dryRunContent([facts({ errors: ["bad"] })], isCategory);
    expect(dryRunVerdict(report)).toBe("blocked_only");
  });

  it("says ready when there is work and the work is clean", () => {
    const report = dryRunContent([facts()], isCategory);
    expect(dryRunVerdict(report)).toBe("ready");
  });

  it("still says ready when some files are blocked and others are publishable", () => {
    const report = dryRunContent([facts(), facts({ key: "content-staging/nonsense/x.json", category: "nonsense" })], isCategory);
    expect(dryRunVerdict(report)).toBe("ready");
  });
});

describe("large trees", () => {
  it("caps the items but counts the whole set", () => {
    const many = Array.from({ length: DRY_RUN_ITEM_LIMIT + 25 }, (_, i) =>
      facts({ key: `content-staging/qbank/a/${i}.json`, dstKey: `content-files/qbank/a/${i}.json` }),
    );
    const report = dryRunContent(many, isCategory);
    expect(report.items).toHaveLength(DRY_RUN_ITEM_LIMIT);
    expect(report.truncated).toBe(true);
    expect(report.counts.total).toBe(DRY_RUN_ITEM_LIMIT + 25);
    expect(report.counts.new).toBe(DRY_RUN_ITEM_LIMIT + 25);
  });

  it("is not truncated at exactly the limit", () => {
    const exact = Array.from({ length: DRY_RUN_ITEM_LIMIT }, (_, i) =>
      facts({ key: `content-staging/qbank/a/${i}.json`, dstKey: `content-files/qbank/a/${i}.json` }),
    );
    const report = dryRunContent(exact, isCategory);
    expect(report.items).toHaveLength(DRY_RUN_ITEM_LIMIT);
    expect(report.truncated).toBe(false);
  });
});
