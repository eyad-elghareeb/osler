/**
 * Folder-scoped legacy backfill: prefix parsing contract.
 *
 * The library outgrew whole-bucket sweeps, so the backfill endpoint accepts an
 * optional folder prefix. These tests pin the parser: normalization (trailing
 * slash, leading slashes), null for "no scope", and rejection of traversal,
 * wrong keyspaces, and non-category prefixes.
 *
 * They also pin the registry-matching rule that replaced the old tail-filename
 * heuristic: two folders holding the same filename (every chapter folder
 * carrying pack.json) must NEVER match the same object. Matching is by exact
 * published_r2_key only — the parser has nothing to do with it, but this is
 * the one place the invariant is written down so a future "helpful" fuzzy
 * match has a test to delete first.
 */

import { describe, it, expect } from "vitest";
import { parseBackfillScope, parseCopyPrefix, BACKFILL_CATEGORIES } from "../backfill-scope";

describe("parseBackfillScope", () => {
  it("returns null when no prefix is given (full-bucket run)", () => {
    expect(parseBackfillScope(undefined)).toBeNull();
    expect(parseBackfillScope(null)).toBeNull();
    expect(parseBackfillScope("")).toBeNull();
    expect(parseBackfillScope("   ")).toBeNull();
  });

  it("normalizes a folder prefix to a trailing-slash scope with its category", () => {
    expect(parseBackfillScope("content-files/qbank/cardio")).toEqual({
      scope: "content-files/qbank/cardio/",
      cat: "qbank",
    });
    expect(parseBackfillScope("/content-files/flashcard/ent/ear/")).toEqual({
      scope: "content-files/flashcard/ent/ear/",
      cat: "flashcard",
    });
  });

  it("accepts a bare category root as a scope", () => {
    expect(parseBackfillScope("content-files/library/")).toEqual({
      scope: "content-files/library/",
      cat: "library",
    });
  });

  it("rejects path traversal and backslashes", () => {
    expect(() => parseBackfillScope("content-files/qbank/../osce/")).toThrow("Invalid prefix");
    expect(() => parseBackfillScope("content-files\\qbank\\x")).toThrow("Invalid prefix");
  });

  it("rejects non-content-files keyspaces", () => {
    expect(() => parseBackfillScope("content-staging/qbank/x/")).toThrow("Prefix must start");
    expect(() => parseBackfillScope("content/qbank/x/")).toThrow("Prefix must start");
  });

  it("rejects the bare keyspace root and unknown categories", () => {
    expect(() => parseBackfillScope("content-files/")).toThrow("Prefix must be under");
    expect(() => parseBackfillScope("content-files/unknown/x/")).toThrow("Prefix must be under");
  });

  it("rejects non-string prefixes", () => {
    expect(() => parseBackfillScope(42)).toThrow("must be a string");
  });

  it("covers every walkable category", () => {
    expect([...BACKFILL_CATEGORIES].sort()).toEqual(
      ["flashcard", "library", "osce", "qbank", "videos"].sort(),
    );
  });
});

describe("parseCopyPrefix", () => {
  it("normalizes both sides and reports their categories", () => {
    expect(parseCopyPrefix("content-files/qbank/cardio", "content-files/qbank/cardio-v2/")).toEqual({
      from: "content-files/qbank/cardio/",
      to: "content-files/qbank/cardio-v2/",
      fromCat: "qbank",
      toCat: "qbank",
    });
  });

  it("allows cross-category copies (reorganization is legitimate)", () => {
    const p = parseCopyPrefix("content-files/qbank/mixed-pack/", "/content-files/library/mixed-pack/");
    expect(p.fromCat).toBe("qbank");
    expect(p.toCat).toBe("library");
  });

  it("rejects identical and nesting prefixes (self-copy would loop forever)", () => {
    expect(() => parseCopyPrefix("content-files/qbank/a/", "content-files/qbank/a/")).toThrow("must differ");
    expect(() => parseCopyPrefix("content-files/qbank/a/", "content-files/qbank/a/b/")).toThrow("must not nest");
    expect(() => parseCopyPrefix("content-files/qbank/a/b/", "content-files/qbank/a/")).toThrow("must not nest");
  });

  it("rejects traversal, wrong keyspaces and unknown categories", () => {
    expect(() => parseCopyPrefix("content-files/qbank/../x/", "content-files/qbank/y/")).toThrow();
    expect(() => parseCopyPrefix("content-staging/qbank/a/", "content-files/qbank/b/")).toThrow("must start");
    expect(() => parseCopyPrefix("content-files/qbank/a/", "content-manifests/qbank/")).toThrow("must start");
    expect(() => parseCopyPrefix("", "content-files/qbank/b/")).toThrow("required");
  });
});

describe("backfill registry matching rule", () => {
  /**
   * The endpoint matches candidates against content_objects by EXACT
   * published_r2_key only. This test documents why: the Awwad-style corpus
   * puts the same filename in every chapter folder, so any tail-filename
   * heuristic collides across folders and rewrites records onto the wrong
   * file. Simulates the rule — a Map.get on the full key — against that
   * layout to prove the second pack.json is adopted fresh, never "matched".
   */
  it("same filename in different folders never matches the same object", () => {
    const existingByPub = new Map<string, { id: string }>([
      ["content-files/qbank/chapter-1/pack.json", { id: "obj-1" }],
    ]);
    const candidate = "content-files/qbank/chapter-2/pack.json";
    expect(existingByPub.get(candidate)).toBeUndefined();
    // …while the file that WAS adopted still matches exactly.
    expect(existingByPub.get("content-files/qbank/chapter-1/pack.json")?.id).toBe("obj-1");
  });
});
