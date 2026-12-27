/**
 * Round 84: the last two spellings of the widening family rounds
 * 62–83 closed one surface at a time.
 *
 * A known JSON body field under another case (`{"DryRun":true}`,
 * `{"Cohort":"2026"}`) was silently ignored — every reader looks the
 * name up by exact spelling — so the import wrote while the caller
 * believed it was a rehearsal, and the grant answered unscoped. A
 * case-variant of a consequential field now refuses in
 * `safeParseJSON`, naming the exact spelling; unknown keys (content
 * data, record-id maps whose keys may differ only by case) stay
 * untouched. The MCP JSON-RPC entry parsed with bare `JSON.parse`,
 * outside even round 82's duplicate-key refusal, so
 * `{"confirm":false,"confirm":true}` deleted on the last value; it
 * now goes through the same parser.
 *
 * The MCP multipart upload read `form.get("file") ?? form.get("upload")`
 * first-value-wins: two `file` parts staged the first and silently
 * dropped the second, `file` plus `upload` dropped the alias, and a
 * `File` part beside `file` vanished. Exactly one file part, under
 * its exact name, now stages; anything else refuses naming the field.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import rawMcpIndex from "../mcp/index.ts?raw";
import { caseVariantJsonKey, readJson, safeParseJSON } from "../http";
import { handleMcpUploadRequest } from "../mcp/upload-route";
import { sourceText } from "./source-text";

const mcpIndex = sourceText(rawMcpIndex);

describe("case-variant JSON keys refuse, not silently ignored", () => {
  it("exact spellings and unknown keys parse as before", () => {
    expect(caseVariantJsonKey('{"dryRun":true,"cohort":"2026"}')).toBeNull();
    expect(caseVariantJsonKey('{"Title":"Cardio","Chapter":"ENT"}')).toBeNull();
    // Record-id maps may legitimately hold keys differing only by case.
    expect(caseVariantJsonKey('{"records":{"AbC":1,"aBc":2}}')).toBeNull();
    expect(safeParseJSON('{"records":{"AbC":1,"aBc":2}}')).toEqual({ records: { AbC: 1, aBc: 2 } });
  });

  it("a variant of a consequential field names the exact spelling", () => {
    expect(caseVariantJsonKey('{"DryRun":true}')).toBe("dryRun");
    expect(caseVariantJsonKey('{"dryrun":true}')).toBe("dryRun");
    expect(caseVariantJsonKey('{"Cohort":"2026"}')).toBe("cohort");
    expect(caseVariantJsonKey('{"COHORTID":"2026"}')).toBe("cohortId");
    expect(caseVariantJsonKey('{"Scope":"admin"}')).toBe("scope");
    expect(() => safeParseJSON('{"DryRun":true}')).toThrow(
      'JSON key "DryRun" must use its exact spelling "dryRun"',
    );
  });

  it("a variant beside the exact spelling refuses too, at any depth", () => {
    expect(caseVariantJsonKey('{"cohort":"2026","Cohort":"all"}')).toBe("cohort");
    expect(caseVariantJsonKey('{"params":{"arguments":{"Confirm":true}}}')).toBe("confirm");
    expect(caseVariantJsonKey('{"ops":[{"Force":true}]}')).toBe("force");
  });

  it("an escaped variant decodes before comparison; values are not keys", () => {
    expect(caseVariantJsonKey('{"Dry\\u0052un":true}')).toBe("dryRun");
    expect(caseVariantJsonKey('{"note":"\\"DryRun\\":true"}')).toBeNull();
    expect(caseVariantJsonKey('{"dryRun":true,"note":"Cohort"}')).toBeNull();
  });

  it("malformed text is left for JSON.parse to refuse", () => {
    expect(caseVariantJsonKey('{"note":')).toBeNull();
    expect(() => safeParseJSON('{"DryRun":')).toThrow();
  });

  it("readJson rejects a variant body naming the field", async () => {
    const request = new Request("https://osler.test/v1/admin/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"DryRun":true}',
    });
    await expect(readJson(request)).rejects.toThrow(
      'JSON key "DryRun" must use its exact spelling "dryRun"',
    );
  });

  it("the MCP JSON-RPC entry parses through the same gate", () => {
    expect(mcpIndex).toContain("safeParseJSON(bodyRead.text)");
    expect(mcpIndex).not.toContain("JSON.parse(bodyRead.text)");
  });
});

describe("duplicate multipart file parts refuse, not first-wins", () => {
  const log = { info() {}, warn() {}, error() {} };
  const deps = {
    json: (body: unknown, status: number) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    rateLimit: () => true,
    auditLog: async () => {},
  };
  const auth = { authorization: "Bearer osler_mcp_test-token" };

  function makeEnv() {
    const stored = new Map<string, Uint8Array>();
    const encoder = new TextEncoder();
    const tokenRow = {
      token_id: "tok-1", scopes: "content_admin", expires_at: null, revoked_at: null,
      id: "user-1", username: "tester", display_name: "Tester", role: "student",
      _scopes: "content_admin", sync_shard: null,
    };
    const db = { prepare: () => ({ bind: () => ({ first: async () => tokenRow }) }) };
    const bucket = {
      put: async (key: string, value: any) => void stored.set(key, typeof value === "string" ? encoder.encode(value) : value),
      get: async (key: string) => (stored.has(key) ? { text: async () => new TextDecoder().decode(stored.get(key)!), arrayBuffer: async () => stored.get(key)!.buffer } : null),
      delete: async (key: string) => void stored.delete(key),
      list: async ({ prefix }: { prefix: string }) => ({
        objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: stored.get(key)!.length, uploaded: 1700000000000 })),
        truncated: false,
      }),
    };
    return { env: { DB: db, CONTENT: bucket }, stored };
  }

  async function post(form: FormData) {
    const { env, stored } = makeEnv();
    const res = await handleMcpUploadRequest(
      new Request("https://host/v1/mcp/upload", { method: "POST", headers: auth, body: form }),
      env, "https://host", log, "1.2.3.4", deps as any,
    );
    return { res, body: (await res.json()) as any, stored };
  }

  const pack = (name: string) => new File(['{"questions":[]}'], name, { type: "application/json" });

  it("one file part stages, under either exact alias", async () => {
    for (const field of ["file", "upload"]) {
      const form = new FormData();
      form.append(field, pack("a.json"));
      const { res, body } = await post(form);
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ ok: true, filename: "a.json" });
    }
  });

  it("two file parts refuse instead of staging the first", async () => {
    const form = new FormData();
    form.append("file", pack("first.json"));
    form.append("file", pack("second.json"));
    const { res, body, stored } = await post(form);
    expect(res.status).toBe(400);
    expect(body.error).toContain("'file' must appear once");
    expect(stored.size).toBe(0);
  });

  it("file plus its upload alias refuses instead of dropping one", async () => {
    const form = new FormData();
    form.append("file", pack("a.json"));
    form.append("upload", pack("b.json"));
    const { res, body, stored } = await post(form);
    expect(res.status).toBe(400);
    expect(body.error).toContain("exactly one");
    expect(stored.size).toBe(0);
  });

  it("a case-variant part refuses naming the exact spelling, alone or beside file", async () => {
    const alone = new FormData();
    alone.append("File", pack("a.json"));
    const a = await post(alone);
    expect(a.res.status).toBe(400);
    expect(a.body.error).toContain("'file'");

    const beside = new FormData();
    beside.append("file", pack("a.json"));
    beside.append("FILE", pack("b.json"));
    const b = await post(beside);
    expect(b.res.status).toBe(400);
    expect(b.stored.size).toBe(0);
  });

  it("an extra file part under an unknown name refuses; extra text fields stay", async () => {
    const extra = new FormData();
    extra.append("file", pack("a.json"));
    extra.append("attachment", pack("b.json"));
    const { res, stored } = await post(extra);
    expect(res.status).toBe(400);
    expect(stored.size).toBe(0);

    const text = new FormData();
    text.append("note", "hello");
    text.append("file", pack("a.json"));
    const ok = await post(text);
    expect(ok.res.status).toBe(200);
  });
});
