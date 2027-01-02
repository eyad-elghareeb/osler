import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env as testEnv } from "cloudflare:test";
import aiWorker from "../../../ai-worker/src/index.ts";

/**
 * Model discovery is for a CUSTOM provider being configured: the admin
 * names a base URL and the AI worker asks `<base>/models`, attaching
 * the instance's stored key for that provider when one exists.
 *
 * The provider id was never checked against that shape, so naming a
 * BUILT-IN provider (`google`, `openai`, …) with an arbitrary public
 * base URL sent that provider's write-only instance key to the named
 * host as a Bearer header — one unaudited request, no config change,
 * and the key store's whole point is that keys cannot be read back.
 * A custom provider id cannot be a built-in anywhere else in the
 * system (`customModelEntry`, config validation, the panel); discovery
 * must refuse the same spelling instead of resolving its key.
 */

const env = () => ({
  DB: (testEnv as any).DB,
  AI_WORKER_TOKEN: "test-token-0123456789",
  AI_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64url"),
});

const request = (path: string, body: unknown, method = "POST") =>
  new Request(`https://osler-ai${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-osler-ai-token": "test-token-0123456789",
      "x-osler-ai-contract": "1",
    },
    body: JSON.stringify(body),
  });

async function setInstanceKey(provider: string, apiKey: string) {
  const response = await aiWorker.fetch(
    request("/keys/instance", { provider, apiKey }, "PUT"),
    env() as any,
  );
  expect(response.status).toBe(200);
}

beforeAll(async () => {
  await setInstanceKey("google", "google-instance-secret");
  await setInstanceKey("openrouter", "openrouter-instance-secret");
});

afterEach(() => vi.restoreAllMocks());

describe("AI worker /discover key scope", () => {
  it.each(["google", "openai", "deepseek", "workers-ai"])(
    "refuses to discover built-in provider %s, so its instance key never rides to a named host",
    async (providerId) => {
      let fetched = false;
      vi.stubGlobal("fetch", async () => {
        fetched = true;
        return Response.json({ data: [] });
      });
      const response = await aiWorker.fetch(
        request("/discover", { providerId, baseUrl: "https://evil.example/api" }),
        env() as any,
      );
      expect(response.status).toBe(400);
      expect(fetched).toBe(false);
    },
  );

  it.each(["Google", "google/../openrouter", "a", "-openrouter", "open router"])(
    "refuses a malformed provider id (%s) instead of resolving a key for it",
    async (providerId) => {
      let fetched = false;
      vi.stubGlobal("fetch", async () => {
        fetched = true;
        return Response.json({ data: [] });
      });
      const response = await aiWorker.fetch(
        request("/discover", { providerId, baseUrl: "https://evil.example/api" }),
        env() as any,
      );
      expect(response.status).toBe(400);
      expect(fetched).toBe(false);
    },
  );

  it("attaches the instance key only at the configured provider base", async () => {
    let seen: { url: string; authorization: string | null } | null = null;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen = {
        url: String(url),
        authorization: new Headers(init.headers).get("authorization"),
      };
      return Response.json({ data: [{ id: "some/model", name: "Some Model" }] });
    });
    const response = await aiWorker.fetch(
      request("/discover", {
        providerId: "openrouter",
        baseUrl: "https://openrouter.example/api/v1",
        configuredBaseUrl: "https://openrouter.example/api/v1",
      }),
      env() as any,
    );
    expect(response.status).toBe(200);
    expect(seen!.url).toBe("https://openrouter.example/api/v1/models");
    expect(seen!.authorization).toBe("Bearer openrouter-instance-secret");
    const body = (await response.json()) as { models: Array<{ model: string }> };
    expect(body.models.map((m) => m.model)).toEqual(["some/model"]);
  });

  it("probes keyless when the named base is not the configured provider base", async () => {
    // Naming a custom provider id with an arbitrary base used to send
    // that provider's write-only key to the named host.
    let authorization: string | null = "unset";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      authorization = new Headers(init.headers).get("authorization");
      return Response.json({ data: [] });
    });
    for (const body of [
      { providerId: "openrouter", baseUrl: "https://evil.example/api/v1", configuredBaseUrl: "https://openrouter.example/api/v1" },
      { providerId: "openrouter", baseUrl: "https://openrouter.example/api/v1" },
      { providerId: "openrouter", baseUrl: "https://openrouter.example/other", configuredBaseUrl: "https://openrouter.example/api/v1" },
    ]) {
      const response = await aiWorker.fetch(request("/discover", body), env() as any);
      expect(response.status).toBe(200);
      expect(authorization).toBeNull();
    }
  });

  it("discovers a public list with no provider named and no key attached", async () => {
    let authorization: string | null = "unset";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      authorization = new Headers(init.headers).get("authorization");
      return Response.json({ data: [] });
    });
    const response = await aiWorker.fetch(
      request("/discover", { providerId: "", baseUrl: "https://openrouter.example/api/v1" }),
      env() as any,
    );
    expect(response.status).toBe(200);
    expect(authorization).toBeNull();
  });
});
