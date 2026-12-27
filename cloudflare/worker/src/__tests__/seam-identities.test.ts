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
import { mintExamAssetTicket } from "../exam-asset-ticket";
import { handleSupportThreadsList, handleSupportTicketsStatus } from "../support";
import { SUPPORT_BODY_TOKEN_MAX_ENTRIES, supportBodyTokenEntries } from "../support-token-caps";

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

/** A D1 stub answering the classifier's reads from fixed rows. `reads`
 *  counts prepare() calls so a test can pin the seam's D1 cost. */
async function stubEnv() {
  const mcpHash = await sha256b64(MCP_TOKEN);
  const supportHash = await sha256b64(SUPPORT_TOKEN);
  const reads = { count: 0 };
  const db = {
    prepare(sql: string) {
      reads.count++;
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
        async all() {
          if (sql.includes("support_messages")) return { results: [] };
          if (sql.includes("support_threads")) {
            return {
              results: statement.args.map((id) => ({
                id, user_id: "u-student", cohort_id: "2027", access_token_hash: supportHash, deleted_at: null,
                source: "app", category: "bug", subject: "help", status: "open", version: 1,
                created_at: 1, updated_at: 1, resolved_at: null, context: null, ticket_no: null,
              })),
            };
          }
          if (sql.includes("support_tickets")) {
            return {
              results: statement.args.map((id) => ({
                id, thread_id: "thread-1", user_id: "u-student", cohort_id: "2027",
                access_token_hash: supportHash, deleted_at: null, source: "app", category: "bug",
                subject: "help", message: "m", context: null, status: "open", reply: null,
                version: 1, created_at: 1, updated_at: 1, resolved_at: null, ticket_no: null,
              })),
            };
          }
          return { results: [] };
        },
      };
      return statement;
    },
  };
  return { DB: db, JWT_SECRET, reads } as any;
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

  it("classifies an API token as its account at the instance endpoints only", async () => {
    const env = await stubEnv();
    const headers = { authorization: `Bearer ${MCP_TOKEN}` };
    expect(await classify(env, "/v1/admin/instance/version", { headers }))
      .toEqual({ kind: "account", userId: "u-ca", sessionId: null, via: "instance-token" });
    expect(await classify(env, "/v1/admin/instance/content-backup", { method: "POST", headers }))
      .toMatchObject({ kind: "account", userId: "u-ca", via: "instance-token" });
    // Classification is not authorization: the route still refuses a
    // non-admin token there, and the token is no identity elsewhere in admin.
    expect(await classify(env, "/v1/admin/users", { headers })).toBeNull();
    expect(await classify(env, "/v1/admin/instance/version")).toEqual({ kind: "route-owned" });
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

  it("classifies an exam-asset ticket as its account, at the asset door only", async () => {
    const env = await stubEnv();
    const ticket = await mintExamAssetTicket(env, "exam-1", "u-student", Date.now() + 60_000, "attempt-1");
    expect(await classify(env, `/v1/exams/exam-1/assets/images/a.png?t=${encodeURIComponent(ticket)}`))
      .toEqual({ kind: "account", userId: "u-student", sessionId: null, via: "exam-asset-ticket" });
    expect(await classify(env, `/c/2027/v1/exams/exam-1/assets/images/a.png?t=${encodeURIComponent(ticket)}`))
      .toMatchObject({ kind: "account", userId: "u-student" });
    // Forged, expired, wrong-exam and absent tickets are the route's 401.
    expect(await classify(env, "/v1/exams/exam-1/assets/images/a.png?t=junk")).toEqual({ kind: "route-owned" });
    expect(await classify(env, "/v1/exams/exam-1/assets/images/a.png")).toEqual({ kind: "route-owned" });
    const expired = await mintExamAssetTicket(env, "exam-1", "u-student", Date.now() - 1_000, "attempt-1");
    expect(await classify(env, `/v1/exams/exam-1/assets/images/a.png?t=${encodeURIComponent(expired)}`))
      .toEqual({ kind: "route-owned" });
    expect(await classify(env, `/v1/exams/exam-2/assets/images/a.png?t=${encodeURIComponent(ticket)}`))
      .toEqual({ kind: "route-owned" });
    // The ticket is not an identity anywhere else.
    expect(await classify(env, `/v1/content/qbank/x.json?t=${encodeURIComponent(ticket)}`)).toBeNull();
    expect(await classify(env, `/v1/exams/exam-1?t=${encodeURIComponent(ticket)}`)).toBeNull();
  });

  it("caps body-token entries the same way on the seam and the route", async () => {
    const env = await stubEnv();
    const junk = Object.fromEntries(
      Array.from({ length: SUPPORT_BODY_TOKEN_MAX_ENTRIES }, (_, i) => [`junk-${i}`, "junk-token-value-0123456789"]),
    );
    // A valid token past the cap is honoured by NEITHER side: the seam does
    // not scope it and the route does not answer it.
    const pastCap = { ...junk, "thread-1": SUPPORT_TOKEN };
    const post = (path: string, body: unknown) => new Request(`https://worker.example${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(await classify(env, "/v1/support/threads", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessTokens: pastCap }),
    })).toEqual({ kind: "route-owned" });
    const listPastCap = await handleSupportThreadsList(post("/v1/support/threads", { accessTokens: pastCap }), env, null, "", {} as any);
    expect((await listPastCap.json() as any).threads).toEqual([]);
    const statusPastCap = await handleSupportTicketsStatus(
      post("/v1/support/tickets/status", { ids: ["ticket-1"], accessTokens: { ...junk, "ticket-1": SUPPORT_TOKEN } }),
      env, null, "", {} as any,
    );
    expect((await statusPastCap.json() as any).tickets).toEqual([]);

    // The same token inside the cap scopes on the seam and answers on the route.
    const withinCap = { "thread-1": SUPPORT_TOKEN, ...junk };
    expect(await classify(env, "/v1/support/threads", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessTokens: withinCap }),
    })).toEqual({ kind: "guest", cohortId: "2027", via: "support-token" });
    const listWithinCap = await handleSupportThreadsList(post("/v1/support/threads", { accessTokens: withinCap }), env, null, "", {} as any);
    expect((await listWithinCap.json() as any).threads.map((t: any) => t.id)).toEqual(["thread-1"]);
  });

  it("verifies a body of junk tokens with one batched D1 read, not one per entry", async () => {
    const env = await stubEnv();
    const accessTokens = Object.fromEntries(
      Array.from({ length: SUPPORT_BODY_TOKEN_MAX_ENTRIES }, (_, i) => [`thread-${i}`, "junk-token-value-0123456789"]),
    );
    const before = env.reads.count;
    expect(await classify(env, "/v1/support/threads", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessTokens }),
    })).toEqual({ kind: "route-owned" });
    expect(env.reads.count - before).toBe(1);
  });

  it("refuses to read an oversized support body in the seam, before D1", async () => {
    const env = await stubEnv();
    const before = env.reads.count;
    const body = JSON.stringify({ accessTokens: { "thread-1": SUPPORT_TOKEN }, padding: "x".repeat(60_000) });
    expect(await classify(env, "/v1/support/threads", {
      method: "POST", headers: { "content-type": "application/json" }, body,
    })).toEqual({ kind: "route-owned" });
    expect(env.reads.count).toBe(before);
    // The route's own read is capped at the same bound and refuses
    // outright (the fetch entry answers the typed refusal as 413), so
    // the valid token inside that body is not answered unscoped either.
    await expect(handleSupportThreadsList(new Request("https://worker.example/v1/support/threads", {
      method: "POST", headers: { "content-type": "application/json" }, body,
    }), env, null, "", {} as any)).rejects.toMatchObject({ name: "BodyRefusalError", status: 413 });
  });

  it("shares one token-length window between seam and route", async () => {
    // The entry helper both sides import: length and id caps, slice first.
    expect(supportBodyTokenEntries({ a: "short" })).toEqual([]);
    expect(supportBodyTokenEntries({ a: "x".repeat(513) })).toEqual([]);
    expect(supportBodyTokenEntries({ ["i".repeat(65)]: SUPPORT_TOKEN })).toEqual([]);
    expect(supportBodyTokenEntries({ "thread-1": SUPPORT_TOKEN })).toEqual([["thread-1", SUPPORT_TOKEN]]);
    // A header token outside the window is not classified, however it hashes.
    const env = await stubEnv();
    expect(await classify(env, "/v1/support/threads/thread-1", { headers: { "x-support-token": "x".repeat(600) } }))
      .toEqual({ kind: "route-owned" });
  });

  it("charges the per-IP classification budget before support work", async () => {
    const env = await stubEnv();
    const headers = { "x-support-token": SUPPORT_TOKEN, "cf-connecting-ip": "203.0.113.99" };
    let last: unknown = null;
    for (let i = 0; i < 121; i++) {
      last = await classify(env, "/v1/support/threads/thread-1", { headers });
    }
    expect(last).toEqual({ kind: "rate-limited" });
    // A different IP still classifies: the budget is per caller, not global.
    expect(await classify(env, "/v1/support/threads/thread-1", {
      headers: { "x-support-token": SUPPORT_TOKEN, "cf-connecting-ip": "203.0.113.100" },
    })).toEqual({ kind: "guest", cohortId: "2027", via: "support-token" });
  });
});
