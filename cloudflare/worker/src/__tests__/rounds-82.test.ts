/**
 * Round 82: a repeated key inside a JSON request body was read
 * last-value-wins (`JSON.parse`), the same widening family as rounds
 * 62–81 in a spelling those rounds had not reached (round 81 closed
 * the query-string repeat; the body repeat was still open).
 * `{"dryRun":true,"dryRun":false}` wrote while a caller — or an audit
 * reading the body first-value-wins — believed it was a rehearsal, and
 * `{"cohort":"2026","cohort":"all"}` answered for every cohort.
 *
 * A repeat now refuses in `safeParseJSON`, the one parser behind
 * readJson/readJsonBody/readJsonLarge, so every route inherits it.
 * No producer here can emit a repeat (`JSON.stringify` cannot), so an
 * identical repeat refuses too rather than being guessed at.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import rawHttp from "../http.ts?raw";
import rawJsonBody from "../json-body.ts?raw";
import { duplicateJsonKey, readJson, safeParseJSON } from "../http";
import { sourceText } from "./source-text";

const http = sourceText(rawHttp);

describe("duplicate JSON keys refuse, not last-wins", () => {
  it("unique keys parse exactly as before, at any depth", () => {
    expect(duplicateJsonKey("{}")).toBeNull();
    expect(duplicateJsonKey('{"dryRun":true,"cohort":"2026"}')).toBeNull();
    expect(duplicateJsonKey('{"a":{"a":1},"b":[{"a":2},{"a":3}]}')).toBeNull();
    expect(safeParseJSON('{"a":{"a":1},"b":[1,"x",null,true]}')).toEqual({
      a: { a: 1 },
      b: [1, "x", null, true],
    });
  });

  it("a conflicting repeat names the key, whichever order", () => {
    expect(duplicateJsonKey('{"dryRun":true,"dryRun":false}')).toBe("dryRun");
    expect(duplicateJsonKey('{"dryRun":false,"dryRun":true}')).toBe("dryRun");
    expect(duplicateJsonKey('{"cohort":"2026","cohort":"all"}')).toBe("cohort");
    expect(duplicateJsonKey('{"a":1,"b":2,"a":3}')).toBe("a");
    expect(() => safeParseJSON('{"dryRun":true,"dryRun":false}')).toThrow(
      'Duplicate JSON key "dryRun" must appear once',
    );
  });

  it("an identical repeat refuses too: no producer can emit one", () => {
    expect(duplicateJsonKey('{"limit":50,"limit":50}')).toBe("limit");
  });

  it("nested and array-element repeats refuse", () => {
    expect(duplicateJsonKey('{"pack":{"status":"draft","status":"published"}}')).toBe("status");
    expect(duplicateJsonKey('{"ops":[{"id":1},{"id":2,"id":3}]}')).toBe("id");
    expect(duplicateJsonKey('[{"a":1,"a":2}]')).toBe("a");
  });

  it("an escaped spelling is the same key", () => {
    expect(duplicateJsonKey('{"dryRun":true,"dry\\u0052un":false}')).toBe("dryRun");
    expect(duplicateJsonKey('{"a\\"b":1,"a\\"b":2}')).toBe('a"b');
  });

  it("key-shaped string values are not keys", () => {
    expect(duplicateJsonKey('{"note":"\\"dryRun\\":true,\\"dryRun\\":false"}')).toBeNull();
    expect(duplicateJsonKey('{"a":"b","b":"a"}')).toBeNull();
    expect(duplicateJsonKey('{"a":"} , { \\"a\\" : 1"}')).toBeNull();
    expect(duplicateJsonKey('["a","a"]')).toBeNull();
  });

  it("malformed text is left for JSON.parse to refuse", () => {
    expect(duplicateJsonKey('{"a":')).toBeNull();
    expect(duplicateJsonKey('{"a":"unterminated}')).toBeNull();
    expect(duplicateJsonKey("not json")).toBeNull();
    expect(() => safeParseJSON('{"a":')).toThrow();
  });

  it("a hostile key name is not echoed into the error", () => {
    const body = '{"a\\nb":1,"a\\nb":2}';
    expect(duplicateJsonKey(body)).toBe("a\nb");
    expect(() => safeParseJSON(body)).toThrow("Duplicate JSON key must appear once");
  });
});

describe("every body reader inherits the refusal", () => {
  it("readJson rejects a duplicate-key body naming the field", async () => {
    const request = new Request("https://osler.test/v1/admin/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"dryRun":true,"dryRun":false}',
    });
    await expect(readJson(request)).rejects.toThrow(
      'Duplicate JSON key "dryRun" must appear once',
    );
  });

  it("readJson still answers the generic message for malformed JSON", async () => {
    const request = new Request("https://osler.test/v1/admin/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{nope",
    });
    await expect(readJson(request)).rejects.toThrow("Invalid JSON body");
  });

  it("safeParseJSON is the single gate behind all three readers", () => {
    // Round 86 moved the scan to json-body.ts so the AI worker shares
    // it; http.ts re-exports it and its readers still route through it.
    expect(sourceText(rawJsonBody)).toContain("const scan = scanJson(text, knownFields(extraKnownFields))");
    expect(http.match(/safeParseJSON\(text, 32\)/g)).toHaveLength(2);
  });

  it("the depth cap survives the single scan, brackets in strings aside", () => {
    const deep = `${"[".repeat(33)}1${"]".repeat(33)}`;
    expect(() => safeParseJSON(deep)).toThrow("JSON is too deeply nested");
    const atCap = `${"[".repeat(32)}1${"]".repeat(32)}`;
    expect(safeParseJSON(atCap)).toBeDefined();
    expect(safeParseJSON(`{"a":"${"[".repeat(100)}"}`)).toEqual({ a: "[".repeat(100) });
  });
});
