/**
 * Round 85: a body refusal must not be swallowed into defaults.
 *
 * Rounds 82/84 taught the reader to refuse a duplicate key and a
 * case-variant known field, naming the field — but every optional-body
 * route caught the throw the same way it caught an empty body:
 * `.catch(() => ({}))`, `.catch(() => null)`, `catch {}`. The refusal
 * became "no body", and the route proceeded on defaults the caller
 * never chose: `{"category":"questions","category":"all"}` reindexed
 * every category, a refused publish/approve body published with
 * default switches, a refused sync-from-live body dropped the
 * expectedUpdatedAt OCC check, a refused push-unsubscribe body read
 * as absent and deleted every subscription, a refused dry-run body
 * discovered every staged key, and a refused voice body still minted
 * a session. Oversized and too-deep bodies were swallowed the same
 * way.
 *
 * Now a refusal is a typed BodyRefusalError carrying its status.
 * bodyFallback / rethrowBodyRefusal / readBodyOrNull rethrow it while
 * still falling back for an empty or merely malformed optional body,
 * the fetch entry answers it as itself (400/413, naming the field),
 * and audit:body-readers fails on any plain fallback catch or bare
 * try/catch swallow around a body reader, worker-wide. The exam
 * submit route parsed with bare JSON.parse, outside the refusal
 * entirely; it goes through safeParseJSON now.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import rawAdmin from "../admin.ts?raw";
import rawExams from "../exams.ts?raw";
import rawIndex from "../index.ts?raw";
import rawOauth from "../mcp/oauth.ts?raw";
import rawQuestionBanks from "../question-banks.ts?raw";
import rawSupport from "../support.ts?raw";
import rawVoice from "../voice.ts?raw";
import {
  BodyRefusalError,
  bodyFallback,
  readBodyOrNull,
  readJson,
  rethrowBodyRefusal,
} from "../http";
import { sourceText } from "./source-text";

const post = (body: string) =>
  new Request("https://osler.test/v1/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });

describe("a refusal is typed, a malformed body is not", () => {
  it("duplicate and case-variant bodies refuse with status 400 naming the field", async () => {
    const dup = await readJson(post('{"category":"questions","category":"all"}')).catch((e) => e);
    expect(dup).toBeInstanceOf(BodyRefusalError);
    expect(dup.status).toBe(400);
    expect(dup.message).toContain('Duplicate JSON key "category"');

    const variant = await readJson(post('{"DryRun":true}')).catch((e) => e);
    expect(variant).toBeInstanceOf(BodyRefusalError);
    expect(variant.message).toContain('must use its exact spelling "dryRun"');
  });

  it("an oversized body refuses with status 413", async () => {
    const big = await readJson(post(`{"note":"${"x".repeat(1_000_001)}"}`)).catch((e) => e);
    expect(big).toBeInstanceOf(BodyRefusalError);
    expect(big.status).toBe(413);
  });

  it("a too-deep body refuses instead of reading as malformed", async () => {
    const deep = `{"a":${'{"a":'.repeat(40)}1${"}".repeat(40)}}`;
    const err = await readJson(post(deep)).catch((e) => e);
    expect(err).toBeInstanceOf(BodyRefusalError);
    expect(err.message).toContain("too deeply nested");
  });

  it("a merely malformed or empty body is not a refusal", async () => {
    for (const body of ["", "{nope", "not json"]) {
      const err = await readJson(post(body)).catch((e) => e);
      expect(err).not.toBeInstanceOf(BodyRefusalError);
      expect(err.message).toBe("Invalid JSON body");
    }
  });
});

describe("optional-body fallbacks keep the distinction", () => {
  it("bodyFallback falls back for malformed, rethrows a refusal", async () => {
    await expect(readJson(post("{nope")).catch(bodyFallback({}))).resolves.toEqual({});
    await expect(readJson(post("")).catch(bodyFallback(null))).resolves.toBeNull();
    await expect(
      readJson(post('{"silent":true,"silent":false}')).catch(bodyFallback({})),
    ).rejects.toThrow('Duplicate JSON key "silent"');
    await expect(readJson(post('{"Force":true}')).catch(bodyFallback(null))).rejects.toThrow(
      'must use its exact spelling "force"',
    );
  });

  it("readBodyOrNull answers null for malformed, rethrows a refusal", async () => {
    await expect(readBodyOrNull(post("{nope"))).resolves.toBeNull();
    await expect(readBodyOrNull(post('{"endpoint":"a","endpoint":"b"}'))).rejects.toBeInstanceOf(
      BodyRefusalError,
    );
    await expect(readBodyOrNull(post('{"cohort":"2026"}'))).resolves.toEqual({ cohort: "2026" });
  });

  it("rethrowBodyRefusal passes ordinary errors through", () => {
    expect(() => rethrowBodyRefusal(new Error("Invalid JSON body"))).not.toThrow();
    expect(() => rethrowBodyRefusal(new BodyRefusalError("nope"))).toThrow("nope");
  });
});

describe("no route swallows a refusal into defaults", () => {
  const sources: Record<string, string> = {
    admin: sourceText(rawAdmin),
    exams: sourceText(rawExams),
    index: sourceText(rawIndex),
    oauth: sourceText(rawOauth),
    questionBanks: sourceText(rawQuestionBanks),
    support: sourceText(rawSupport),
    voice: sourceText(rawVoice),
  };

  it("no plain fallback catch remains on a body reader", () => {
    for (const [name, text] of Object.entries(sources)) {
      expect(text, name).not.toMatch(/\breadJson(?:Large|Body)?\([^)]*\)\.catch\(\(\) =>/);
    }
  });

  it("the consequential optional bodies use bodyFallback / rethrow", () => {
    // Reindex-all, publish/approve defaults, the OCC check, push
    // delete-all and the voice mint were the proceed-on-default sites.
    expect(sources.admin).toContain("readJson(request).catch(bodyFallback({} as any))");
    expect(sources.admin).toContain("catch (error) { rethrowBodyRefusal(error); }");
    expect(sources.admin).toContain("rethrowBodyRefusal(error); expected = undefined;");
    expect(sources.index).toContain("error instanceof BodyRefusalError");
    expect(sources.voice).toContain("ctx.readJson(request).catch(bodyFallback(null))");
    expect(sources.oauth).toContain('"refusal" in read');
  });

  it("exam submit parses through the refusal gate, not bare JSON.parse", () => {
    expect(sources.exams).toContain("body = safeParseJSON(rawBody);");
    expect(sources.exams).not.toContain("body = JSON.parse(rawBody);");
  });
});
