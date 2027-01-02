import { describe, it, expect } from "vitest";
import { handleAuthorizeGet, handleAuthorizePost, handleConsentInfo, handleToken, type McpOAuthHost } from "../mcp/oauth";

// Scope-grant rules: the approver picks a scope on the consent page. Staff can
// grant content_admin/admin (only an `admin` approver may grant `admin`), any
// signed-in account can grant `student`, and a plain (student) account that
// requests an authoring scope is downgraded to `student`. These tests pin that
// anti-escalation boundary plus the scope plumbing into minted tokens.

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i++) str += String.fromCharCode(arr[i]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function b64urlChallenge(verifier: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

interface StubDbOpts {
  userRole?: string;
  claimedScope?: string;
  claimRow?: Record<string, unknown> | null;
  onCodesInsert?: (scope: unknown) => void;
  onTokenInsert?: (scopes: unknown) => void;
  onTokenRow?: (args: unknown[]) => void;
  seenBefore?: boolean;
  knownClient?: boolean;
}

function stubDb(opts: StubDbOpts = {}) {
  const { userRole = "admin", claimedScope = "content_admin", claimRow = undefined, onCodesInsert, onTokenInsert, onTokenRow, seenBefore = false, knownClient = true } = opts;
  return {
    DB: {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => {
          if (sql.startsWith("SELECT client_name, redirect_uris FROM mcp_oauth_clients")) {
            if (!knownClient) return null;
            return { client_name: "TestApp", redirect_uris: JSON.stringify([CALLBACK, "https://app.example/mcp/callback"]) };
          }
          if (sql.startsWith("SELECT 1 AS ok FROM mcp_oauth_codes")) {
            return seenBefore ? { ok: 1 } : null;
          }
          if (sql.startsWith("UPDATE mcp_oauth_codes SET used_at")) {
            if (claimRow === null) return null;
            if (claimRow !== undefined) return claimRow;
            return { client_id: "osler_mc_test", user_id: "user-1", scope: claimedScope, redirect_uri: CALLBACK, code_challenge: await b64urlChallenge("verifier-0123456789-0123456789-0123456789ab") };
          }
          if (sql.startsWith("SELECT id, role") && sql.includes("FROM users")) return { id: "user-1", role: userRole, _scopes: userRole === "content_admin" ? "content_admin" : null };
          if (sql.startsWith("SELECT client_name FROM mcp_oauth_clients")) return { client_name: "TestApp" };
          return null;
        },
        run: async () => {
          if (sql.startsWith("INSERT INTO mcp_oauth_codes")) onCodesInsert?.(args[3]);
          if (sql.startsWith("INSERT INTO api_tokens")) {
            onTokenInsert?.(args[5]);
            onTokenRow?.(args);
          }
          return { meta: { changes: 1 } };
        },
      }),
    }),
    },
  } as unknown as Parameters<typeof handleAuthorizePost>[1];
}

function stubHost(role: string): McpOAuthHost {
  return {
    requireWebSession: async () => ({ id: "user-1", username: "approver", displayName: "Approver", role }),
    rateLimit: () => true,
    sha256: async (v: string) =>
      [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)))]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(""),
    auditLog: async () => {},
    now: () => 1_700_000_000_000,
  };
}

function postJson(body: Record<string, unknown>): Request {
  return new Request("https://worker.test/v1/mcp/oauth/authorize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const authParams = async (scope?: string) => ({
  client_id: "osler_mc_test",
  redirect_uri: CALLBACK,
  state: "st-1",
  code_challenge: await b64urlChallenge("verifier-0123456789-0123456789-0123456789ab"),
  code_challenge_method: "S256",
  ...(scope === undefined ? {} : { scope }),
});

describe("MCP OAuth scope grants", () => {
  it("lets an admin approver grant the admin tier once the foreign host is typed", async () => {
    // The callback is claude.ai, not this instance, so the approver must type
    // the host — that typed value is the confirmation the consent page asks
    // for, and it is enforced here rather than only in the page.
    let stored: unknown;
    const res = await handleAuthorizePost(
      postJson({ ...(await authParams("admin")), confirm_host: "claude.ai" }),
      stubDb({ onCodesInsert: (s) => (stored = s) }),
      "",
      "127.0.0.1",
      stubHost("admin"),
    );
    expect(res.status).toBe(200);
    expect(stored).toBe("admin");
  });

  it("refuses admin scope for a foreign host with no typed confirmation", async () => {
    // Consent phishing: a client that registers a familiar-looking name and
    // points the redirect somewhere else must not get a permanent admin token
    // from a single click.
    let stored: unknown = "not-written";
    const res = await handleAuthorizePost(
      postJson(await authParams("admin")),
      stubDb({ onCodesInsert: (s) => (stored = s) }),
      "",
      "127.0.0.1",
      stubHost("admin"),
    );
    expect(res.status).toBe(400);
    expect(stored).toBe("not-written");
  });

  it("refuses admin scope when the typed host does not match the redirect", async () => {
    let stored: unknown = "not-written";
    const res = await handleAuthorizePost(
      postJson({ ...(await authParams("admin")), confirm_host: "claude.ai.evil.test" }),
      stubDb({ onCodesInsert: (s) => (stored = s) }),
      "",
      "127.0.0.1",
      stubHost("admin"),
    );
    expect(res.status).toBe(400);
    expect(stored).toBe("not-written");
  });

  it("refuses when a content_admin approver grants the admin tier", async () => {
    let stored: unknown = "not-written";
    const res = await handleAuthorizePost(
      postJson(await authParams("admin")),
      stubDb({ onCodesInsert: (s) => (stored = s) }),
      "",
      "127.0.0.1",
      stubHost("content_admin"),
    );
    expect(res.status).toBe(403);
    expect(stored).toBe("not-written");
  });

  it("lets a student account grant the student tier", async () => {
    let stored: unknown;
    const res = await handleAuthorizePost(postJson({ ...(await authParams("student")), confirm_host: "claude.ai" }), stubDb({ onCodesInsert: (s) => (stored = s) }), "", "127.0.0.1", stubHost("student"));
    expect(res.status).toBe(200);
    expect(stored).toBe("student");
  });

  it("downgrades an authoring scope requested by a student account", async () => {
    let stored: unknown;
    const res = await handleAuthorizePost(postJson({ ...(await authParams("content_admin")), confirm_host: "claude.ai" }), stubDb({ onCodesInsert: (s) => (stored = s) }), "", "127.0.0.1", stubHost("student"));
    expect(res.status).toBe(200);
    expect(stored).toBe("student");
  });

  it("refuses an admin grant requested by a student account", async () => {
    let stored: unknown = "not-written";
    const res = await handleAuthorizePost(postJson(await authParams("admin")), stubDb({ onCodesInsert: (s) => (stored = s) }), "", "127.0.0.1", stubHost("student"));
    expect(res.status).toBe(403);
    expect(stored).toBe("not-written");
  });

  it("defaults a student account's unscoped request to student", async () => {
    let stored: unknown;
    const res = await handleAuthorizePost(postJson({ ...(await authParams()), confirm_host: "claude.ai" }), stubDb({ onCodesInsert: (s) => (stored = s) }), "", "127.0.0.1", stubHost("student"));
    expect(res.status).toBe(200);
    expect(stored).toBe("student");
  });

  it("defaults a staff approver's unscoped request to content_admin", async () => {
    let stored: unknown;
    const res = await handleAuthorizePost(
      postJson({ ...(await authParams()), confirm_host: "claude.ai" }),
      stubDb({ onCodesInsert: (s) => (stored = s) }),
      "",
      "127.0.0.1",
      stubHost("content_admin"),
    );
    expect(res.status).toBe(200);
    expect(stored).toBe("content_admin");
  });

  it("defaults to content_admin when no scope is requested", async () => {
    let stored: unknown;
    const res = await handleAuthorizePost(
      postJson({ ...(await authParams()), confirm_host: "claude.ai" }),
      stubDb({ onCodesInsert: (s) => (stored = s) }),
      "",
      "127.0.0.1",
      stubHost("content_admin"),
    );
    expect(res.status).toBe(200);
    expect(stored).toBe("content_admin");
  });

  it("requires the same typed confirmation for content_admin, not only for admin", async () => {
    // content_admin is not the lesser ask: it reads drafts and answer keys
    // across the instance. Leaving the typed confirmation to `admin` alone made
    // the cheaper-looking consent the one worth phishing for.
    let stored: unknown = "not-written";
    const refused = await handleAuthorizePost(
      postJson(await authParams("content_admin")),
      stubDb({ onCodesInsert: (s) => (stored = s) }),
      "",
      "127.0.0.1",
      stubHost("content_admin"),
    );
    expect(refused.status).toBe(400);
    expect(stored).toBe("not-written");

    const confirmed = await handleAuthorizePost(
      postJson({ ...(await authParams("content_admin")), confirm_host: "claude.ai" }),
      stubDb({ onCodesInsert: (s) => (stored = s) }),
      "",
      "127.0.0.1",
      stubHost("content_admin"),
    );
    expect(confirmed.status).toBe(200);
    expect(stored).toBe("content_admin");
  });

  it("does not ask for a typed host when the redirect stays on this instance", async () => {
    const own = "https://app.example/mcp/callback";
    let stored: unknown;
    const res = await handleAuthorizePost(
      postJson({ client_id: "osler_mc_test", redirect_uri: own, state: "st-1", code_challenge: await b64urlChallenge("verifier-0123456789-0123456789-0123456789ab"), code_challenge_method: "S256", scope: "content_admin" }),
      { ...stubDb({ onCodesInsert: (s) => (stored = s) }), ALLOWED_ORIGIN: "https://app.example" } as any,
      "https://app.example",
      "127.0.0.1",
      stubHost("content_admin"),
    );
    expect(res.status).toBe(200);
    expect(stored).toBe("content_admin");
  });

  it("rejects unknown or multiple scopes", async () => {
    for (const scope of ["superuser", "content_admin admin"]) {
      const res = await handleAuthorizePost(postJson(await authParams(scope)), stubDb(), "", "127.0.0.1", stubHost("admin"));
      expect(res.status).toBe(400);
    }
  });

  it("mints the token with the granted scope", async () => {
    let minted: unknown;
    const res = await handleToken(
      postJson({ grant_type: "authorization_code", code: "osler_ac_x", code_verifier: "verifier-0123456789-0123456789-0123456789ab", client_id: "osler_mc_test", redirect_uri: CALLBACK }),
      stubDb({ claimedScope: "admin", onTokenInsert: (s) => (minted = s) }),
      "",
      "127.0.0.1",
      stubHost("admin"),
    );
    expect(res.status).toBe(200);
    expect(minted).toBe("admin");
    expect((await res.json() as any).scope).toBe("admin");
  });

  it("refuses an admin grant when the approver was demoted before exchange", async () => {
    const res = await handleToken(
      postJson({ grant_type: "authorization_code", code: "osler_ac_x", code_verifier: "verifier-0123456789-0123456789-0123456789ab", client_id: "osler_mc_test", redirect_uri: CALLBACK }),
      stubDb({ claimedScope: "admin", userRole: "content_admin" }),
      "",
      "127.0.0.1",
      stubHost("content_admin"),
    );
    expect(res.status).toBe(400);
  });

  it("rejects already-used codes at exchange", async () => {
    const res = await handleToken(
      postJson({ grant_type: "authorization_code", code: "osler_ac_used", code_verifier: "verifier-0123456789-0123456789-0123456789ab", client_id: "osler_mc_test", redirect_uri: CALLBACK }),
      stubDb({ claimRow: null }),
      "",
      "127.0.0.1",
      stubHost("admin"),
    );
    expect(res.status).toBe(400);
  });
});

describe("MCP OAuth token lifetime", () => {
  it("mints an expiring token, not a permanent one", async () => {
    // A token created by a consent click must not outlive the reason it was
    // granted: unlike a hand-minted token (expires_at NULL), OAuth tokens get
    // a 60-day bound that verifyApiToken enforces.
    let row: unknown[] = [];
    const db = stubDb({ onTokenRow: (args) => (row = args) });
    const post = (body: Record<string, unknown>) =>
      new Request("https://worker.test/v1/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const res = await handleToken(
      post({ grant_type: "authorization_code", code: "code-1", code_verifier: "verifier-0123456789-0123456789-0123456789ab", client_id: "osler_mc_test", redirect_uri: CALLBACK }),
      db,
      "",
      "127.0.0.1",
      stubHost("admin"),
    );
    expect(res.status).toBe(200);
    const expiresAt = Number(row[7]);
    const now = 1_700_000_000_000;
    expect(Number.isFinite(expiresAt)).toBe(true);
    expect(expiresAt).toBeGreaterThan(now);
    expect(expiresAt - now).toBe(60 * 24 * 60 * 60 * 1000);
  });
});

describe("MCP OAuth consent display", () => {
  // The consent page used to render client_name / first_time from query
  // params. A hand-built link straight to /mcp-authorize (skipping the
  // worker GET) could set first_time=0 and a familiar name over an
  // attacker-registered client, inheriting the not-first-time
  // reassurance. Display state now comes only from the authenticated
  // consent-info answer, and the authorize redirect carries none of it.
  const consentInfo = (body: Record<string, unknown>, db: any, host: McpOAuthHost) =>
    handleConsentInfo(
      new Request("https://worker.test/v1/mcp/oauth/consent-info", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      db,
      "",
      "127.0.0.1",
      host,
    );

  it("answers the registered name and first-time for this client_id", async () => {
    const res = await consentInfo(await authParams("content_admin"), stubDb(), stubHost("admin"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ client_name: "TestApp", first_time: true });
  });

  it("clears first-time only when this client_id authorized before", async () => {
    const res = await consentInfo(await authParams("content_admin"), stubDb({ seenBefore: true }), stubHost("admin"));
    expect(res.status).toBe(200);
    expect((await res.json() as any).first_time).toBe(false);
  });

  it("refuses without a web session", async () => {
    const host = { ...stubHost("admin"), requireWebSession: async () => null };
    const res = await consentInfo(await authParams("content_admin"), stubDb(), host);
    expect(res.status).toBe(401);
  });

  it("refuses an unknown client instead of echoing a display name", async () => {
    const res = await consentInfo(await authParams("content_admin"), stubDb({ knownClient: false }), stubHost("admin"));
    expect(res.status).toBe(400);
    expect((await res.json() as any).client_name).toBeUndefined();
  });

  it("refuses a redirect_uri not registered for the client", async () => {
    const res = await consentInfo(
      { ...(await authParams("content_admin")), redirect_uri: "https://evil.example/callback" },
      stubDb(),
      stubHost("admin"),
    );
    expect(res.status).toBe(400);
  });

  it("sends no display params on the authorize redirect", async () => {
    const params = new URLSearchParams({
      ...(await authParams("content_admin")),
      // Spoofed display params riding the authorize link must not be
      // forwarded to the consent page either.
      client_name: "Claude",
      first_time: "0",
      redirect_host: "claude.ai",
      own_host: "1",
    });
    const res = await handleAuthorizeGet(
      new Request(`https://worker.test/v1/mcp/oauth/authorize?${params}`),
      { ...stubDb(), ALLOWED_ORIGIN: "https://app.example" } as any,
      "",
      "127.0.0.1",
      stubHost("admin"),
    );
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe("https://app.example/mcp-authorize");
    for (const key of ["client_name", "first_time", "redirect_host", "own_host", "error", "error_description"]) {
      expect(location.searchParams.has(key)).toBe(false);
    }
    expect(location.searchParams.get("client_id")).toBe("osler_mc_test");
    expect(location.searchParams.get("redirect_uri")).toBe(CALLBACK);
  });
});
