import { describe, it, expect } from "vitest";
import { handleAuthorizeGet, handleAuthorizePost, handleConsentInfo, handleRegister, handleToken, type McpOAuthHost } from "../mcp/oauth";
import { caseVariantQueryParam } from "../core";
import { needsTypedHostConfirmation } from "@/lib/osler/mcp-consent";

// Round 104: the MCP OAuth consent page must ask for exactly what the
// worker demands, and the OAuth doors must refuse a reinterpreted
// payload instead of granting a different flow/scope than asked for.
//
// - The worker requires the typed-host confirmation for BOTH staff
//   scopes on a foreign redirect host (content_admin reads drafts and
//   answer keys), but the consent page only asked for `admin` — so the
//   default staff consent (content_admin, e.g. connecting Claude)
//   always failed with a 400 the page never let the approver satisfy.
// - response_type was never read: response_type=token ran the code
//   flow answering ok. A blank scope= read as "no scope named" and
//   granted the staff default.
// - The JSON body reader String()-coerced every value, so
//   scope:["admin"] granted admin, scope:null granted the default,
//   and grant_type:["authorization_code"] exchanged a code.
// - Registration ignored grant/response metadata with no supported
//   value in it: grant_types:["refresh_token"] or
//   response_types:["token"] registered a code-flow client the caller
//   never asked for, and token_endpoint_auth_method:"client_secret_basic"
//   registered a public client.
// - `include` (admin exam detail) and `response_type` were missing
//   from the case-variant parameter table, so ?Include=attempts /
//   ?Response_Type=token were silently ignored.

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i++) str += String.fromCharCode(arr[i]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function challenge(): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("verifier-0123456789-0123456789-0123456789ab")));
}

function stubDb(onCodesInsert?: (scope: unknown) => void, inserted?: unknown[]) {
  return {
    DB: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          first: async () => {
            if (sql.startsWith("SELECT client_name, redirect_uris FROM mcp_oauth_clients")) {
              return { client_name: "TestApp", redirect_uris: JSON.stringify([CALLBACK]) };
            }
            if (sql.startsWith("UPDATE mcp_oauth_codes SET used_at")) {
              return { client_id: "osler_mc_test", user_id: "user-1", scope: "content_admin", redirect_uri: CALLBACK, code_challenge: await challenge() };
            }
            if (sql.startsWith("SELECT id, role")) return { id: "user-1", role: "admin", _scopes: null };
            if (sql.startsWith("SELECT client_name FROM mcp_oauth_clients")) return { client_name: "TestApp" };
            return null;
          },
          run: async () => {
            if (sql.startsWith("INSERT INTO mcp_oauth_codes")) onCodesInsert?.(args[3]);
            if (sql.startsWith("INSERT INTO mcp_oauth_clients")) inserted?.push(...args);
            return { meta: { changes: 1 } };
          },
        }),
      }),
    },
    ALLOWED_ORIGIN: "https://app.example",
  } as never;
}

const host: McpOAuthHost = {
  requireWebSession: async () => ({ id: "user-1", username: "approver", displayName: "Approver", role: "admin" }),
  rateLimit: () => true,
  sha256: async () => "",
  auditLog: async () => {},
  now: () => 1_700_000_000_000,
};

const postJson = (path: string, body: unknown) =>
  new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const authBody = async (extra: Record<string, unknown> = {}) => ({
  client_id: "osler_mc_test",
  redirect_uri: CALLBACK,
  state: "st-1",
  code_challenge: await challenge(),
  code_challenge_method: "S256",
  scope: "content_admin",
  confirm_host: "claude.ai",
  ...extra,
});

describe("rounds-104 consent page asks for what the worker demands", () => {
  it("typed host is required for every scope on a foreign host, never for own host", () => {
    // Round 2: student scope (notes/sessions/progress) is not a
    // lesser ask — a single-click consent to a spoofed client name
    // was the phishing path.
    expect(needsTypedHostConfirmation("content_admin", false)).toBe(true);
    expect(needsTypedHostConfirmation("admin", false)).toBe(true);
    expect(needsTypedHostConfirmation("student", false)).toBe(true);
    expect(needsTypedHostConfirmation("content_admin", true)).toBe(false);
    expect(needsTypedHostConfirmation("admin", true)).toBe(false);
    expect(needsTypedHostConfirmation("student", true)).toBe(false);
  });
});

describe("rounds-104 authorize refuses a reinterpreted flow/scope", () => {
  it("response_type other than code refuses on POST and mints nothing", async () => {
    let stored: unknown = "not-written";
    const res = await handleAuthorizePost(
      postJson("/v1/mcp/oauth/authorize", await authBody({ response_type: "token" })),
      stubDb((s) => (stored = s)),
      "",
      "127.0.0.1",
      host,
    );
    expect(res.status).toBe(400);
    expect(stored).toBe("not-written");
  });

  it("response_type=code and an absent response_type still grant", async () => {
    for (const extra of [{ response_type: "code" }, {}]) {
      const res = await handleAuthorizePost(postJson("/v1/mcp/oauth/authorize", await authBody(extra)), stubDb(), "", "127.0.0.1", host);
      expect(res.status).toBe(200);
    }
  });

  it("response_type=token on GET lands on the consent page as an error, not a grantable request", async () => {
    const q = new URLSearchParams({
      client_id: "osler_mc_test",
      redirect_uri: CALLBACK,
      response_type: "token",
      code_challenge: await challenge(),
      code_challenge_method: "S256",
    });
    const res = await handleAuthorizeGet(new Request(`https://worker.test/v1/mcp/oauth/authorize?${q}`), stubDb(), "", "127.0.0.1", host);
    expect(res.status).toBe(302);
    // The redirect carries no display/error params for the page to
    // render (a hand-built consent link could spoof them); the page's
    // consent-info fetch is where the refusal surfaces, fail-closed.
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.searchParams.get("error")).toBeNull();
    expect(location.searchParams.get("response_type")).toBe("token");
    const info = await handleConsentInfo(
      postJson("/v1/mcp/oauth/consent-info", Object.fromEntries(q)),
      stubDb(),
      "",
      "127.0.0.1",
      host,
    );
    expect(info.status).toBe(400);
    expect((await info.json() as any).error).toBe("unsupported_response_type");
  });

  it("a blank scope refuses instead of granting the staff default", async () => {
    for (const scope of ["", "   "]) {
      let stored: unknown = "not-written";
      const res = await handleAuthorizePost(
        postJson("/v1/mcp/oauth/authorize", await authBody({ scope })),
        stubDb((s) => (stored = s)),
        "",
        "127.0.0.1",
        host,
      );
      expect(res.status).toBe(400);
      expect(stored).toBe("not-written");
    }
  });

  it("non-string JSON values refuse instead of String()-coercing into a grant", async () => {
    for (const extra of [{ scope: ["admin"] }, { scope: null }, { scope: true }, { client_id: ["osler_mc_test"] }, { confirm_host: ["claude.ai"] }]) {
      let stored: unknown = "not-written";
      const res = await handleAuthorizePost(
        postJson("/v1/mcp/oauth/authorize", await authBody(extra)),
        stubDb((s) => (stored = s)),
        "",
        "127.0.0.1",
        host,
      );
      expect(res.status).toBe(400);
      expect(stored).toBe("not-written");
    }
  });

  it("a non-object JSON body refuses", async () => {
    const res = await handleAuthorizePost(postJson("/v1/mcp/oauth/authorize", ["scope", "admin"]), stubDb(), "", "127.0.0.1", host);
    expect(res.status).toBe(400);
  });

  it("token exchange refuses a coerced grant_type", async () => {
    const res = await handleToken(
      postJson("/v1/mcp/oauth/token", {
        grant_type: ["authorization_code"],
        code: "osler_ac_x",
        code_verifier: "verifier-0123456789-0123456789-0123456789ab",
        client_id: "osler_mc_test",
        redirect_uri: CALLBACK,
      }),
      stubDb(),
      "",
      "127.0.0.1",
      host,
    );
    expect(res.status).toBe(400);
  });
});

describe("rounds-104 registration refuses metadata with no supported value", () => {
  const register = (body: Record<string, unknown>, inserted: unknown[] = []) =>
    handleRegister(postJson("/v1/mcp/oauth/register", body), stubDb(undefined, inserted), "https://worker.test", "203.0.113.1", host);
  const uris = [CALLBACK];

  it("grant_types without authorization_code refuses and stores nothing", async () => {
    const inserted: unknown[] = [];
    const res = await register({ redirect_uris: uris, grant_types: ["refresh_token"] }, inserted);
    expect(res.status).toBe(400);
    expect(inserted).toEqual([]);
  });

  it("response_types without code refuses and stores nothing", async () => {
    for (const response_types of [["token"], "code", [123], []]) {
      const inserted: unknown[] = [];
      const res = await register({ redirect_uris: uris, response_types }, inserted);
      expect(res.status).toBe(400);
      expect(inserted).toEqual([]);
    }
  });

  it("a token endpoint auth method we do not implement refuses", async () => {
    const inserted: unknown[] = [];
    const res = await register({ redirect_uris: uris, token_endpoint_auth_method: "client_secret_basic" }, inserted);
    expect(res.status).toBe(400);
    expect(inserted).toEqual([]);
  });

  it("the metadata real MCP clients send still registers", async () => {
    const res = await register({
      redirect_uris: uris,
      client_name: "Claude",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    expect(res.status).toBe(201);
  });
});

describe("rounds-104 case-variant table covers include and response_type", () => {
  it("refuses the variant spellings, accepts the exact ones", () => {
    expect(caseVariantQueryParam(new URLSearchParams("Include=attempts"))).toBe("include");
    expect(caseVariantQueryParam(new URLSearchParams("Response_Type=token"))).toBe("response_type");
    expect(caseVariantQueryParam(new URLSearchParams("include=attempts&response_type=code"))).toBeNull();
  });
});
