/**
 * Round 83: the ambiguity family of rounds 81-82 in its two remaining
 * spellings.
 *
 * Case-variant query params: `?Cohort=2026`, `?LIMIT=1` or `?Q=cardio`
 * name a known parameter in a case no reader looks up, so the request
 * answered unfiltered while the caller believed the filter was on.
 * A known name under any other case now refuses (400) at the fetch
 * entry, naming the canonical spelling; exact spellings (camelCase
 * included) and unknown tracking params keep answering.
 *
 * Duplicate MCP OAuth form fields: the authorize/token bodies are
 * form-encoded, so the fetch-entry query guard cannot see them, and
 * `.get` read first-value-wins — `scope=student&scope=admin`, two
 * `redirect_uri` or two `code` values granted/exchanged for whichever
 * came first while the consent page or client believed the other.
 * A case variant (`Scope=admin`) was ignored and the default scope
 * granted. Conflicting repeats and case variants now refuse in
 * readBody, for the JSON spelling too; an identical repeat is
 * unambiguous and keeps answering.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import rawIndex from "../index.ts?raw";
import { caseVariantQueryParam } from "../core";
import { handleAuthorizePost, handleToken, type McpOAuthHost } from "../mcp/oauth";
import { sourceText } from "./source-text";

const index = sourceText(rawIndex);
const params = (query: string) => new URLSearchParams(query);

describe("case-variant query params refuse, not silently ignored", () => {
  it("exact spellings and unknown names are unambiguous", () => {
    expect(caseVariantQueryParam(params(""))).toBeNull();
    expect(caseVariantQueryParam(params("cohort=2026&limit=10&q=cardio"))).toBeNull();
    expect(caseVariantQueryParam(params("userId=u1&subjectType=quiz&maxPages=3"))).toBeNull();
    expect(caseVariantQueryParam(params("chapter=A&tag=X&client_id=abc"))).toBeNull();
    expect(caseVariantQueryParam(params("utm_source=share&Foo=bar"))).toBeNull();
  });

  it("a known name under another case names the canonical spelling", () => {
    expect(caseVariantQueryParam(params("Cohort=2026"))).toBe("cohort");
    expect(caseVariantQueryParam(params("COHORT=all"))).toBe("cohort");
    expect(caseVariantQueryParam(params("LIMIT=1"))).toBe("limit");
    expect(caseVariantQueryParam(params("Q=cardio"))).toBe("q");
    expect(caseVariantQueryParam(params("userid=u1"))).toBe("userId");
    expect(caseVariantQueryParam(params("USERID=u1"))).toBe("userId");
    expect(caseVariantQueryParam(params("client_Id=abc"))).toBe("client_id");
    expect(caseVariantQueryParam(params("Chapter=A"))).toBe("chapter");
    expect(caseVariantQueryParam(params("cohort=2026&Cohort=all"))).toBe("cohort");
  });

  it("index refuses a case variant at the fetch entry, before scope", () => {
    expect(index).toContain("caseVariantQueryParam(url.searchParams)");
    expect(index).toContain("must use its exact spelling");
    expect(index.indexOf("caseVariantQueryParam(url.searchParams)")).toBeLessThan(
      index.indexOf("resolveRequestScope({"),
    );
  });
});

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

function stubDb(onCodesInsert: (scope: unknown) => void) {
  return {
    DB: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          first: async () =>
            sql.startsWith("SELECT client_name, redirect_uris FROM mcp_oauth_clients")
              ? { client_name: "TestApp", redirect_uris: JSON.stringify([CALLBACK]) }
              : null,
          run: async () => {
            if (sql.startsWith("INSERT INTO mcp_oauth_codes")) onCodesInsert(args[3]);
            return { meta: { changes: 1 } };
          },
        }),
      }),
    },
  } as unknown as Parameters<typeof handleAuthorizePost>[1];
}

function stubHost(): McpOAuthHost {
  return {
    requireWebSession: async () => ({ id: "user-1", username: "approver", displayName: "Approver", role: "admin" }),
    rateLimit: () => true,
    sha256: async () => "00",
    auditLog: async () => {},
    now: () => 1_700_000_000_000,
  };
}

function postForm(path: string, body: string): Request {
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
}

const authorizeForm = (extra: string) =>
  `client_id=osler_mc_test&redirect_uri=${encodeURIComponent(CALLBACK)}&state=st-1` +
  `&code_challenge=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&code_challenge_method=S256&${extra}`;

describe("duplicate MCP OAuth form fields refuse, not first-wins", () => {
  it("a conflicting scope repeat mints no code, whichever order", async () => {
    for (const extra of ["scope=student&scope=admin", "scope=admin&scope=student"]) {
      let stored: unknown = "not-written";
      const res = await handleAuthorizePost(
        postForm("/v1/mcp/oauth/authorize", authorizeForm(extra)),
        stubDb((s) => (stored = s)),
        "",
        "127.0.0.1",
        stubHost(),
      );
      expect(res.status).toBe(400);
      expect(stored).toBe("not-written");
      expect((await res.json() as { error_description: string }).error_description).toContain("scope");
    }
  });

  it("a case-variant scope field refuses instead of granting the default", async () => {
    let stored: unknown = "not-written";
    const res = await handleAuthorizePost(
      postForm("/v1/mcp/oauth/authorize", authorizeForm("Scope=admin")),
      stubDb((s) => (stored = s)),
      "",
      "127.0.0.1",
      stubHost(),
    );
    expect(res.status).toBe(400);
    expect(stored).toBe("not-written");
  });

  it("an identical repeat is unambiguous and still grants", async () => {
    let stored: unknown;
    const res = await handleAuthorizePost(
      postForm("/v1/mcp/oauth/authorize", authorizeForm("scope=student&scope=student&confirm_host=claude.ai")),
      stubDb((s) => (stored = s)),
      "",
      "127.0.0.1",
      stubHost(),
    );
    expect(res.status).toBe(200);
    expect(stored).toBe("student");
  });

  it("a conflicting code repeat refuses at the token endpoint before any claim", async () => {
    const res = await handleToken(
      postForm(
        "/v1/mcp/oauth/token",
        "grant_type=authorization_code&code=first&code=second&code_verifier=v" +
          `&client_id=osler_mc_test&redirect_uri=${encodeURIComponent(CALLBACK)}`,
      ),
      stubDb(() => {}),
      "",
      "127.0.0.1",
      stubHost(),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; error_description: string };
    expect(body.error).toBe("invalid_request");
    expect(body.error_description).toContain("code");
  });
});
