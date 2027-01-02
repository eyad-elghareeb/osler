import { describe, expect, it } from "vitest";
import { handleProtectedResource, handleToken, isValidRedirectUri, type McpOAuthHost } from "../mcp/oauth";
import { mintRealtimeTicket, verifyRealtimeTicket } from "../realtime-hub";
import { signProposal, verifyProposal } from "../ai-assistant";
import aiWorker from "../../../ai-worker/src/index.ts";

// Security exploration round (2027-01-02): MCP OAuth shape checks, the
// CORS "*" fallback, the AI worker's shared-secret floor, and exact
// two-part bearer tokens. Each case is a shape the server used to
// accept and now refuses, or a header it used to emit and now omits.

const host: McpOAuthHost = {
  requireWebSession: async () => null,
  rateLimit: () => true,
  sha256: async () => "",
  auditLog: async () => {},
  now: () => 1_700_000_000_000,
};

describe("MCP OAuth redirect URIs refuse embedded credentials", () => {
  it("rejects userinfo that disguises the real callback host", () => {
    expect(isValidRedirectUri("https://claude.ai@evil.example/cb")).toBe(false);
    expect(isValidRedirectUri("https://user:pass@claude.ai/cb")).toBe(false);
    expect(isValidRedirectUri("cursor://user@callback")).toBe(false);
  });

  it("still accepts the callbacks real clients register", () => {
    expect(isValidRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isValidRedirectUri("http://127.0.0.1:8976/callback")).toBe(true);
    expect(isValidRedirectUri("cursor://anysphere.cursor-mcp/oauth/callback")).toBe(true);
  });
});

describe("MCP OAuth PKCE verifier shape", () => {
  it("refuses a short verifier before claiming the code", async () => {
    let claimed = false;
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({
            first: async () => {
              claimed = true;
              return null;
            },
            run: async () => ({ meta: { changes: 1 } }),
          }),
        }),
      },
    } as unknown as Parameters<typeof handleToken>[1];
    const res = await handleToken(
      new Request("https://worker.test/v1/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code: "osler_ac_x",
          code_verifier: "short",
          client_id: "osler_mc_test",
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        }),
      }),
      env,
      "",
      "127.0.0.1",
      host,
    );
    expect(res.status).toBe(400);
    // The refusal is about shape, so the live code is not burned.
    expect(claimed).toBe(false);
  });
});

describe("CORS never falls back to *", () => {
  it("omits access-control-allow-origin when no origin was admitted", () => {
    const res = handleProtectedResource(new Request("https://worker.test/.well-known/oauth-protected-resource"), "");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("echoes an admitted origin exactly", () => {
    const res = handleProtectedResource(
      new Request("https://worker.test/.well-known/oauth-protected-resource"),
      "https://app.example",
    );
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.example");
  });
});

describe("AI worker shared-secret floor", () => {
  const health = (token: string) =>
    aiWorker.fetch(
      new Request("https://ai.test/health", {
        headers: { "x-osler-ai-token": token, "x-osler-ai-contract": "1" },
      }),
      { AI_WORKER_TOKEN: token } as any,
    );

  it("refuses to run on a short token, even when the caller presents it", async () => {
    const res = await health("short");
    expect(res.status).toBe(503);
  });

  it("answers health with a token of at least 16 characters", async () => {
    const res = await health("0123456789abcdef");
    expect(res.status).toBe(200);
  });
});

describe("bearer tokens are exactly two parts", () => {
  it("a realtime ticket with a trailing segment does not verify", async () => {
    const secrets = { JWT_SECRET: "test-secret-for-realtime" };
    const { ticket } = await mintRealtimeTicket(secrets, "sess-1", "user-1");
    expect(await verifyRealtimeTicket(secrets, ticket)).toEqual({ userId: "user-1", sessionId: "sess-1" });
    expect(await verifyRealtimeTicket(secrets, `${ticket}.extra`)).toBeNull();
  });

  it("an assistant proposal with a trailing segment does not verify", async () => {
    const token = await signProposal("osler-ai-proposal:test-secret", {
      id: "p1",
      userId: "user-1",
      scope: "admin",
      tool: "publish_content",
      args: { id: "x" },
      argsHash: "abc",
      exp: Date.now() + 60_000,
    });
    expect((await verifyProposal("osler-ai-proposal:test-secret", token)).ok).toBe(true);
    expect(await verifyProposal("osler-ai-proposal:test-secret", `${token}.extra`)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});
