/**
 * The seam classifier (shape B): MCP tokens, realtime tickets and support
 * tokens become account/guest identities centrally, bound to their own door.
 *
 * The properties pinned here are the ones a route-by-route exemption would
 * lose: a narrow credential is not an identity anywhere else, an invalid one
 * is the route's refusal rather than a scope, and a support token scopes to
 * its thread's batch.
 */
import { describe, expect, it } from "vitest";
import { classifySeamIdentity } from "../seam-identities";
import { mintRealtimeTicket } from "../realtime-hub";

const enc = new TextEncoder();
function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i += 0x8000) str += String.fromCharCode.apply(null, [...arr.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(await crypto.subtle.digest("SHA-256", enc.encode(v)));

const JWT_SECRET = "seam-identities-test-secret";
const MCP_TOKEN = "osler_mcp_test-token-value";
const SUPPORT_TOKEN = "support-token-value-0123456789abcdef";

/** A D1 stub answering the classifier's reads from fixed rows. */
async function stubEnv() {
  const mcpHash = await sha256b64(MCP_TOKEN);
  const supportHash = await sha256b64(SUPPORT_TOKEN);
  const db = {
    prepare(sql: string) {
      const statement = {
        args: [] as unknown[],
        bind(...args: unknown[]) {
          statement.args = args;
          return statement;
        },
        async first() {
          if (sql.includes("api_tokens")) {
            if (statement.args[0] !== mcpHash) return null;
            return {
              token_id: "tok-1", scopes: "content_admin", expires_at: null, revoked_at: null,
              id: "u-ca", username: "ca", display_name: "CA", role: "student",
              cohort_id: "default", membership_cohort_id: "2027", sync_shard: 1, _scopes: "content_admin",
            };
          }
          if (sql.includes("FROM sessions")) return { user_id: "u-student" };
          if (sql.includes("support_threads")) {
            return { id: statement.args[0], user_id: "u-student", cohort_id: "2027", access_token_hash: supportHash, deleted_at: null };
          }
          return null;
        },
      };
      return statement;
    },
  };
  return { DB: db, JWT_SECRET } as any;
}

function classify(env: any, path: string, init: RequestInit = {}) {
  const url = new URL(`https://worker.example${path}`);
  return classifySeamIdentity({ request: new Request(url, init), env, url });
}

describe("classifySeamIdentity", () => {
  it("classifies a valid MCP token as its account, at /v1/mcp only", async () => {
    const env = await stubEnv();
    const headers = { authorization: `Bearer ${MCP_TOKEN}` };
    expect(await classify(env, "/v1/mcp", { method: "POST", headers }))
      .toEqual({ kind: "account", userId: "u-ca", sessionId: null, via: "mcp-token" });
    expect(await classify(env, "/c/2027/v1/mcp", { method: "POST", headers }))
      .toMatchObject({ kind: "account", userId: "u-ca" });
    expect(await classify(env, "/v1/mcp/upload", { method: "POST", headers }))
      .toMatchObject({ kind: "account", userId: "u-ca" });
    // The same credential anywhere else is not an identity at all: a narrow
    // token must not widen into a general session.
    expect(await classify(env, "/v1/sync", { headers })).toBeNull();
    expect(await classify(env, "/v1/admin/users", { headers })).toBeNull();
  });

  it("leaves an absent or invalid MCP token to the route's own refusal", async () => {
    const env = await stubEnv();
    expect(await classify(env, "/v1/mcp", { method: "GET" })).toEqual({ kind: "route-owned" });
    expect(await classify(env, "/v1/mcp", { method: "POST", headers: { authorization: "Bearer osler_mcp_nope" } }))
      .toEqual({ kind: "route-owned" });
  });

  it("classifies a realtime ticket as its account, and a forged one as route-owned", async () => {
    const env = await stubEnv();
    const { ticket } = await mintRealtimeTicket(env, "s-1", "u-student");
    expect(await classify(env, `/v1/realtime?ticket=${encodeURIComponent(ticket)}`))
      .toEqual({ kind: "account", userId: "u-student", sessionId: "s-1", via: "realtime-ticket" });
    expect(await classify(env, "/v1/realtime?ticket=not.a.ticket")).toEqual({ kind: "route-owned" });
    // A ticket is not an identity on any other door either.
    expect(await classify(env, `/v1/sync?ticket=${encodeURIComponent(ticket)}`)).toBeNull();
  });

  it("classifies a support token as a guest scoped to the thread's batch", async () => {
    const env = await stubEnv();
    expect(await classify(env, "/v1/support/threads/thread-1", { headers: { "x-support-token": SUPPORT_TOKEN } }))
      .toEqual({ kind: "guest", cohortId: "2027", via: "support-token" });
    expect(await classify(env, "/v1/support/threads/thread-1", { headers: { "x-support-token": "wrong-token-value-0123456789" } }))
      .toEqual({ kind: "route-owned" });
    expect(await classify(env, "/v1/support/threads/thread-1")).toEqual({ kind: "route-owned" });
  });

  it("classifies the body-token support reads, and anonymous filing as shared", async () => {
    const env = await stubEnv();
    const list = await classify(env, "/v1/support/threads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessTokens: { "thread-1": SUPPORT_TOKEN } }),
    });
    expect(list).toEqual({ kind: "guest", cohortId: "2027", via: "support-token" });

    const empty = await classify(env, "/v1/support/threads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessTokens: {} }),
    });
    expect(empty).toEqual({ kind: "route-owned" });

    const filing = await classify(env, "/v1/support/tickets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "t-1", subject: "help" }),
    });
    expect(filing).toEqual({ kind: "guest", cohortId: "shared", via: "support-filing" });
  });

  it("does not classify ordinary scoped paths", async () => {
    const env = await stubEnv();
    expect(await classify(env, "/v1/content/qbank/x.json")).toBeNull();
    expect(await classify(env, "/v1/me/cohort")).toBeNull();
  });
});
