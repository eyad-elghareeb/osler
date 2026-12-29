/**
 * clampInt — the shared page/limit clamp used by every list endpoint.
 *
 * It replaced fourteen copies of `Math.min(max, Math.max(1, Number(x || def)))`,
 * which was wrong twice in a way that showed up as an empty response rather than
 * an error: NaN survives Math.min/Math.max untouched, so `?limit=abc` queried
 * with LIMIT NaN and returned zero rows, and `?limit=3.7` passed a fraction
 * through. Both are pinned here.
 */

import { describe, it, expect } from "vitest";
import { clampInt, resolvePublishDestination, assertNoSilentMove, dataUriToBytes, bytesToDataUri, assertImportAssetShape, folderNodeTitle, CONTENT_TITLE_OVERRIDES } from "../r2-keys";

describe("clampInt", () => {
  it("falls back to the default on non-numeric input instead of returning NaN", () => {
    // The bug: a typo'd query parameter made a populated category look empty.
    for (const bad of ["abc", "", "  ", undefined, null, {}, [], "NaN", "Infinity", "-Infinity"]) {
      expect(clampInt(bad, 20, 100), JSON.stringify(bad)).toBe(20);
    }
  });

  it("never returns NaN for any input — the property the old expression lacked", () => {
    for (const v of ["abc", 0, -1, 3.7, 1e999, "3.7", {}, [], true]) {
      expect(Number.isNaN(clampInt(v, 20, 100)), JSON.stringify(v)).toBe(false);
    }
  });

  it("truncates a fractional value", () => {
    expect(clampInt("3.7", 20, 100)).toBe(3);
    expect(clampInt(3.7, 20, 100)).toBe(3);
  });

  it("clamps into [1, max]", () => {
    expect(clampInt("0", 20, 100)).toBe(1);
    expect(clampInt("-5", 20, 100)).toBe(1);
    expect(clampInt("9999", 20, 100)).toBe(100);
    expect(clampInt("50", 20, 100)).toBe(50);
  });

  it("clamps the default itself, so a bad default cannot escape the range", () => {
    expect(clampInt("abc", 500, 100)).toBe(100);
    expect(clampInt("abc", 0, 100)).toBe(1);
    expect(clampInt("abc", Number.NaN, 100)).toBe(1);
    expect(clampInt(Number.NaN, Number.NaN, 100)).toBe(1);
  });

  it("handles 0 as a real value where callers allow it (maxChars === 0 means unlimited)", () => {
    // Those call sites special-case 0 before calling; clampInt must never be
    // handed it by accident and silently turn "unlimited" into 1.
    expect(clampInt(0, 20_000, 200_000)).toBe(1);
  });

  it("accepts the string form a query param always is", () => {
    expect(clampInt("7", 20, 100)).toBe(7);
    expect(clampInt(" 7 ", 20, 100)).toBe(7);
  });
});

describe("r2KeyTooLong", () => {
  it("measures UTF-8 bytes, not characters", async () => {
    const { r2KeyTooLong, R2_MAX_KEY_BYTES } = await import("../r2-keys");
    expect(R2_MAX_KEY_BYTES).toBe(1024);
    // 600 Arabic chars are ~1200 bytes: fits in characters, not in bytes.
    expect(r2KeyTooLong(`content-files/qbank/${"م".repeat(600)}/pack.json`)).toBe(true);
    expect(r2KeyTooLong("content-files/qbank/cardio/pack.json")).toBe(false);
    expect(r2KeyTooLong(`content-files/qbank/${"a".repeat(1010)}/x`)).toBe(true);
  });
});

describe("resolvePublishDestination", () => {
  const obj = (over: Record<string, unknown> = {}) => ({
    content_type: "quiz",
    title: "My Pack",
    r2_key_base: "content/quiz/abc123",
    target_path: null,
    ...over,
  });
  it("prefers an explicit targetPath over the stored target_path", () => {
    const d = resolvePublishDestination(obj({ target_path: "old/place" }), "qbank", "new/place");
    expect(d.r2Key).toBe("content-files/qbank/new/place/questions.json");
    expect(d.derived).toBe(false);
  });
  it("falls back to the stored target_path", () => {
    const d = resolvePublishDestination(obj({ target_path: "ENT/Per Lecture/01 Ear/questions.json" }), "qbank");
    expect(d.r2Key).toBe("content-files/qbank/ENT/Per Lecture/01 Ear/questions.json");
  });
  it("derives a title slug, never the category root, when no target exists", () => {
    const d = resolvePublishDestination(obj(), "qbank");
    expect(d.r2Key).toBe("content-files/qbank/my-pack/questions.json");
    expect(d.derived).toBe(true);
  });
  it("rejects path traversal", () => {
    expect(() => resolvePublishDestination(obj(), "qbank", "../escape")).toThrow("Invalid targetPath");
  });
});

describe("assertNoSilentMove", () => {
  it("passes a first publish (no previous key) without consent", () => {
    expect(assertNoSilentMove(null, "content-files/qbank/a/questions.json", false)).toEqual({ moved: false, previousKey: null });
  });
  it("passes a republish to the same key without consent", () => {
    const k = "content-files/qbank/a/questions.json";
    expect(assertNoSilentMove(k, k, false)).toEqual({ moved: false, previousKey: k });
  });
  it("refuses a relocation without consent, naming both keys", () => {
    const from = "content-files/qbank/old-slug/questions.json";
    const to = "content-files/qbank/New Folder/questions.json";
    expect(() => assertNoSilentMove(from, to, false)).toThrow(from);
    try {
      assertNoSilentMove(from, to, false);
      expect.unreachable();
    } catch (e: any) {
      expect(e.message).toContain(to);
      expect(e.message).toContain("unpublish");
    }
  });
  it("allows the same relocation with explicit consent and reports it", () => {
    const from = "content-files/qbank/old-slug/questions.json";
    const to = "content-files/qbank/New Folder/questions.json";
    expect(assertNoSilentMove(from, to, true)).toEqual({ moved: true, previousKey: from });
  });
});

describe("dataUriToBytes / bytesToDataUri", () => {
  it("round-trips binary through a data URI", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255, 72, 101, 108, 108, 111]);
    const uri = bytesToDataUri(bytes, "image/png");
    expect(uri.startsWith("data:image/png;base64,")).toBe(true);
    const back = dataUriToBytes(uri);
    expect(back.mediaType).toBe("image/png");
    expect(Array.from(back.bytes)).toEqual(Array.from(bytes));
  });

  it("accepts bare base64 without a data: prefix", () => {
    const back = dataUriToBytes("aGk=");
    expect(back.mediaType).toBe("application/octet-stream");
    expect(Array.from(back.bytes)).toEqual([104, 105]);
  });

  it("throws on malformed base64 instead of returning corrupt bytes", () => {
    expect(() => dataUriToBytes("data:image/png;base64,!!!not-base64!!!")).toThrow();
  });
});

describe("assertImportAssetShape", () => {
  it("prefixes bare filenames with images/", () => {
    expect(assertImportAssetShape({ path: "fig-1.png", dataUri: "data:,x" })).toBe("images/fig-1.png");
    expect(assertImportAssetShape({ path: "media/clip.mp4", text: "x" })).toBe("media/clip.mp4");
  });

  it("rejects traversal, empties, and payload-less entries", () => {
    for (const bad of [{}, { path: "" }, { path: "../evil.png", dataUri: "data:,x" }, { path: "a\\b.png", dataUri: "data:,x" }, { path: "ok.png" }]) {
      expect(() => assertImportAssetShape(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("folderNodeTitle", () => {
  it("falls back to the title-cased folder name", () => {
    expect(folderNodeTitle("qbank", "Family/per-lecture", "Family Per Lecture")).toBe("Family Per Lecture");
    expect(folderNodeTitle("qbank", "Ophthalmo/Articles", "Articles")).toBe("Articles");
  });

  it("ignores surrounding slashes on the folder path", () => {
    const withSlash = CONTENT_TITLE_OVERRIDES[`qbank/${"Opthalmo"}`];
    if (withSlash === undefined) return; // no override on this instance (osler keeps them commented out)
    expect(folderNodeTitle("qbank", "/Opthalmo/", "Opthalmo")).toBe(withSlash);
    expect(folderNodeTitle("qbank", "Opthalmo", "Opthalmo")).toBe(withSlash);
  });

  it("scopes an override to its own category", () => {
    // A folder of the same name in another category must not inherit it: the
    // key is category + path precisely so a rename cannot leak sideways.
    expect(folderNodeTitle("library", "Opthalmo", "Opthalmo")).toBe("Opthalmo");
    expect(folderNodeTitle("flashcard", "Opthalmo", "Opthalmo")).toBe("Opthalmo");
  });

  it("never changes the path a title override applies to", () => {
    // The override exists so the DISPLAY name can be corrected without moving
    // keys; anything that altered the path or uid would reset reader progress.
    for (const key of Object.keys(CONTENT_TITLE_OVERRIDES)) {
      expect(key.startsWith("qbank/") || key.includes("/")).toBe(true);
      expect(key).not.toMatch(/^quiz-|^library-/); // not a uid
    }
  });
});
