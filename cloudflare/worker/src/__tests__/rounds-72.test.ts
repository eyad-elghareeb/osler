/**
 * Round 72: named scope/title/path fields still changed meaning
 * silently, the same family as rounds 62-71, in the parsers those
 * rounds had not reached.
 *
 * 1. Guest mint (token + verify): a non-string or malformed cohort
 *    normalised to null and read as "named none", minting a credential
 *    for the DEFAULT batch; a malformed semester minted a batch-wide
 *    claim wider than the one asked for.
 * 2. Admin content create/import/adopt/publish/approve: a non-string
 *    cohortId/semesterId/id/publishedKey/targetPath read as unnamed
 *    (created in this scope, duplicated instead of updated, filed at
 *    the root or the stored path), titles clipped at 200, adopt stored
 *    any language string; the version note and reject reason clipped
 *    or dropped.
 * 3. Exams: create/patch titles clipped or fell back to the pack /
 *    stored title. The edit form now caps at the same 200.
 * 4. Question banks: a non-string dbBinding created the bank in "DB",
 *    a non-string mediaPrefix dropped; patch status/name kept the
 *    stored value, and an over-long name stored past create's cap.
 * 5. MCP: resolveSemester/sanitizeTargetPath read non-strings as
 *    unnamed, pack titles and reject reasons clipped, and OAuth
 *    registration String()-coerced/clipped client_name (the name the
 *    authorizing admin decides on) and dropped non-string
 *    redirect_uris entries.
 * 6. Guest presence clipped the display name at 40; the cap is now
 *    the account name's 80 and over-long refuses.
 *
 * Absent/null/"" keeps each default; every other present spelling
 * refuses before any write. No new user-facing strings, so no Arabic
 * translation is owed.
 */
import { describe, expect, it } from "vitest";
import { parseGuestClaimNames } from "../request-scope";
import { resolveSemester } from "../mcp/tools";
import { handleRegister, type McpOAuthHost } from "../mcp/oauth";
import rawAdmin from "../admin.ts?raw";
import rawExams from "../exams.ts?raw";
import rawIndex from "../index.ts?raw";
import rawBanks from "../question-banks.ts?raw";
import rawTools from "../mcp/tools.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const exams = sourceText(rawExams);
const index = sourceText(rawIndex);
const banks = sourceText(rawBanks);
const tools = sourceText(rawTools);

describe("guest mint names refuse instead of widening", () => {
  it("absent/null/empty names none; slugs normalise", () => {
    expect(parseGuestClaimNames({})).toEqual({ ok: true, namedCohort: null, namedSemester: null });
    expect(parseGuestClaimNames({ cohort: null, semester: "" })).toEqual({ ok: true, namedCohort: null, namedSemester: null });
    expect(parseGuestClaimNames(null)).toEqual({ ok: true, namedCohort: null, namedSemester: null });
    expect(parseGuestClaimNames({ cohort: " Batch-2027 ", semester: "SEM-7" })).toEqual({
      ok: true, namedCohort: "batch-2027", namedSemester: "sem-7",
    });
  });

  it("non-string or malformed names refuse, per field", () => {
    for (const bad of [123, true, {}, [], "bad slug!", "-lead", "a".repeat(64)]) {
      expect(parseGuestClaimNames({ cohort: bad })).toEqual({ ok: false, field: "cohort" });
      expect(parseGuestClaimNames({ semester: bad })).toEqual({ ok: false, field: "semester" });
    }
  });

  it("both guest doors parse through the strict helper", () => {
    expect(index).toContain("const namedClaim = parseGuestClaimNames(body);");
    expect(index).toContain("const namedVerifyClaim = parseGuestClaimNames(body);");
    expect(index).not.toContain('namedCohort: typeof body?.cohort === "string"');
    expect(index).not.toContain('namedCohort: typeof body.cohort === "string"');
  });

  it("presence refuses over-long names at the account cap, never clips", () => {
    expect(index).toContain("!validDisplayName(displayName)");
    expect(index).not.toContain("body.displayName.trim().slice(0, 40)");
  });
});

describe("MCP semester naming refuses instead of landing in the active one", () => {
  it("a non-string semester throws before any read", async () => {
    const ctx = { semesterId: "sem-7", env: { DB: { prepare: () => { throw new Error("must not read"); } } } } as never;
    for (const bad of [123, true, {}, []]) {
      await expect(resolveSemester(ctx, "batch", bad)).rejects.toThrow("semesterId must be a string");
    }
    await expect(resolveSemester({ semesterId: null, env: {} } as never, "batch", null)).resolves.toBeNull();
    await expect(resolveSemester({ semesterId: null, env: {} } as never, "batch", "")).resolves.toBeNull();
  });
});

describe("OAuth registration identity refuses instead of coercing", () => {
  const host: McpOAuthHost = {
    requireWebSession: async () => null,
    rateLimit: () => true,
    sha256: async () => "",
    auditLog: async () => {},
    now: () => 1_700_000_000_000,
  };
  const register = (body: Record<string, unknown>, inserted: unknown[] = []) =>
    handleRegister(
      new Request("https://worker.test/v1/mcp/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      {
        DB: {
          prepare: () => ({
            bind: (...args: unknown[]) => ({
              run: async () => { inserted.push(...args); return { meta: { changes: 1 } }; },
            }),
          }),
        },
      } as never,
      "https://worker.test",
      "203.0.113.1",
      host,
    );
  const uris = ["https://claude.ai/api/mcp/auth_callback"];

  it("a well-formed registration still lands, name trimmed", async () => {
    const inserted: unknown[] = [];
    const res = await register({ redirect_uris: uris, client_name: " Claude " }, inserted);
    expect(res.status).toBe(201);
    expect(inserted[1]).toBe("Claude");
    const bare = await register({ redirect_uris: uris });
    expect(bare.status).toBe(201);
    expect((await bare.json() as { client_name: string }).client_name).toBe("MCP client");
  });

  it("coerced, clipped or dropped identity refuses before the insert", async () => {
    for (const bad of [123, true, {}, [], "x".repeat(81)]) {
      const inserted: unknown[] = [];
      const res = await register({ redirect_uris: uris, client_name: bad }, inserted);
      expect(res.status).toBe(400);
      expect(inserted).toEqual([]);
    }
    const inserted: unknown[] = [];
    const res = await register({ redirect_uris: [...uris, 123] }, inserted);
    expect(res.status).toBe(400);
    expect(inserted).toEqual([]);
  });
});

describe("admin/exam/bank/MCP inline guards are pinned", () => {
  it("admin create/import/adopt/publish refuse present-but-invalid names", () => {
    expect(admin).toContain('return json({ error: "cohortId must be a string" }, 400, origin, log);');
    expect(admin).toContain('return json({ error: "semesterId must be a string" }, 400, origin, log);');
    expect(admin).toContain('throw new Error(`${field} must be a string`);');
    expect(admin).toContain('return json({ error: "contentType must be a string" }, 400, origin, log);');
    expect(admin).toContain('return json({ error: "note must be a string of at most 500 characters" }, 400, origin, log);');
    expect(admin).toContain('return json({ error: "reason must be a string of at most 1000 characters" }, 400, origin, log);');
    expect(admin).not.toContain("body.title.trim().slice(0, 200) : null");
    expect(admin).not.toContain("body.reason.trim().slice(0, 1000)");
    expect(admin).not.toContain("body.note.slice(0, 500)");
  });

  it("exam titles refuse instead of clipping or falling back", () => {
    expect(exams.match(/title must be a string of at most 200 characters/g)).toHaveLength(2);
    expect(exams).not.toContain("body.title.trim().slice(0, 200)");
  });

  it("question-bank binding/status/name refuse instead of defaulting", () => {
    expect(banks).toContain('code: "invalid_binding"');
    expect(banks).toContain('code: "invalid_media_prefix"');
    expect(banks).toContain("body.name.trim().length > 120");
  });

  it("MCP pack titles, paths and reasons refuse instead of clipping", () => {
    expect(tools).toContain('throw new ToolError("Invalid targetPath");');
    expect(tools).toContain('throw new ToolError("reason must be a string of at most 1000 characters");');
    expect(tools).not.toContain("reasonInput.trim().slice(0, 1000)");
    expect(tools).not.toContain("titleInput.trim().slice(0, 200)");
    expect(tools).not.toContain("spec.title.trim().slice(0, 200)");
  });
});
