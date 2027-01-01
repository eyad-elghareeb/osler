import { describe, expect, it } from "vitest";
import {
  CUSTOM_CACHE_KEY_HEADER,
  CACHE_TTL_HEADER,
  COLLECT_LOG_PAYLOAD_HEADER,
  METADATA_HEADER,
  NO_WHOLESALE_HEADER,
  SKIP_CACHE_HEADER,
  cacheHeaders,
  gatewayHeaders,
  metadataFor,
} from "../../../ai-worker/src/headers.ts";
import type { ChatRequest } from "../../../ai-worker/src/contract.ts";

function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    contract: 1,
    userId: "user-1",
    funding: "instance",
    feature: "tutor",
    provider: "deepseek",
    model: "deepseek/deepseek-flash",
    body: { messages: [] },
    stream: true,
    gateway: { accountId: "acct", id: "gw" },
    cache: { enabled: false },
    logPayloads: false,
    ...overrides,
  };
}

describe("AI worker: funding never blurs", () => {
  it("never sends a custom cache key, on any funding source", () => {
    // Constraint 1: the gateway's default key already includes the provider
    // auth header and the full body. A prompt-only key would let one payer's
    // cached answer be served to another.
    for (const funding of ["instance", "student"] as const) {
      const headers = gatewayHeaders(request({ funding, cache: { enabled: true, ttlSec: 600 } }), "sk-test", undefined, true);
      expect(headers[CUSTOM_CACHE_KEY_HEADER]).toBeUndefined();
    }
  });

  it("skips the cache for a student-funded call even when the feature opted in", () => {
    const headers = gatewayHeaders(
      request({ funding: "student", cache: { enabled: true, ttlSec: 600 } }),
      "sk-test",
      undefined,
      true,
    );
    expect(headers[SKIP_CACHE_HEADER]).toBe("true");
    expect(headers[CACHE_TTL_HEADER]).toBeUndefined();
  });

  it("lets an instance-funded call opt into a TTL", () => {
    const headers = gatewayHeaders(request({ funding: "instance", cache: { enabled: true, ttlSec: 900 } }), "sk-test", undefined, true);
    expect(headers[CACHE_TTL_HEADER]).toBe("900");
    expect(headers[SKIP_CACHE_HEADER]).toBeUndefined();
  });

  it("leaves an instance-funded call uncached when the feature did not opt in", () => {
    expect(cacheHeaders({ funding: "instance", cache: { enabled: false, ttlSec: 900 } })).toEqual({});
  });
});

describe("AI worker: a call can never fall through to Cloudflare-managed credits", () => {
  it("always sends no-wholesale via the gateway, and no cf-aig-* at all direct", () => {
    for (const funding of ["instance", "student"] as const) {
      expect(gatewayHeaders(request({ funding }), "sk-test", undefined, true)[NO_WHOLESALE_HEADER]).toBe("true");
      const direct = gatewayHeaders(request({ funding }), "sk-test", "gw-token", false);
      expect(Object.keys(direct).filter((name) => name.startsWith("cf-aig-"))).toEqual([]);
    }
  });
});

describe("AI worker: payload logging is opt-in", () => {
  it("stores metadata only by default", () => {
    expect(gatewayHeaders(request(), "sk-test", undefined, true)[COLLECT_LOG_PAYLOAD_HEADER]).toBe("false");
  });

  it("stores payloads only when an admin turned it on", () => {
    expect(gatewayHeaders(request({ logPayloads: true }), "sk-test", undefined, true)[COLLECT_LOG_PAYLOAD_HEADER]).toBe("true");
  });
});

describe("AI worker: metadata", () => {
  it("tags the call with who, which feature and who paid", () => {
    expect(JSON.parse(metadataFor({ userId: "u1", feature: "grade", funding: "student" }))).toEqual({
      user_id: "u1",
      feature: "grade",
      funding: "student",
    });
  });

  it("stays inside the gateway's entry and byte ceilings", () => {
    const value = metadataFor({ userId: "x".repeat(120), feature: "explanation", funding: "instance" });
    const entries = Object.keys(JSON.parse(value));
    expect(entries.length).toBeLessThanOrEqual(10);
    expect(new TextEncoder().encode(value).length).toBeLessThanOrEqual(12_288);
    expect(entries.some((key) => key.startsWith("cf."))).toBe(false);
  });
});

describe("AI worker: the provider key travels as a request credential", () => {
  it("is sent as a bearer token, and the gateway token separately", () => {
    const headers = gatewayHeaders(request(), "sk-live-123", "cf-gateway-token", true);
    expect(headers.authorization).toBe("Bearer sk-live-123");
    expect(headers["cf-aig-authorization"]).toBe("Bearer cf-gateway-token");
  });

  it("never sends the gateway token to a non-gateway host (custom base / direct provider)", () => {
    // attemptTarget passes upstream.viaGateway; a custom-provider base
    // or direct endpoint is a third-party host and must not receive
    // the instance's cf-aig-authorization credential.
    for (const viaGateway of [false, undefined] as const) {
      const headers = gatewayHeaders(request(), "sk-live-123", "cf-gateway-token", viaGateway);
      expect(headers["cf-aig-authorization"]).toBeUndefined();
    }
  });

  it("omits the gateway token when the gateway is unauthenticated", () => {
    expect(gatewayHeaders(request(), "sk-live-123")["cf-aig-authorization"]).toBeUndefined();
  });
});
