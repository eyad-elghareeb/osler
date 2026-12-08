import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker, { isSupportedLiveModel } from "../index";

const testEnv = { ...env, JWT_SECRET: "test-jwt-secret", ALLOWED_ORIGIN: "http://localhost:3000" } as any;

describe("Live voice token", () => {
  it("accepts the Live models the app offers", () => {
    expect(isSupportedLiveModel("gemini-4-live")).toBe(true);
    expect(isSupportedLiveModel("gemini-4-live-translate")).toBe(true);
    expect(isSupportedLiveModel("gemini-3.8-live")).toBe(true);
  });

  it("refuses a model it does not ship", () => {
    expect(isSupportedLiveModel("gemini-4-hydrogen")).toBe(false);
    expect(isSupportedLiveModel("not-a-model")).toBe(false);
    expect(isSupportedLiveModel("")).toBe(false);
  });

  it("answers 401 without a session", async () => {
    const response = await worker.fetch(
      new Request("https://school.example/v1/account/gemini/live-token", {
        method: "POST",
        headers: { Origin: "http://localhost:3000", "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-4-live" }),
      }),
      { ...testEnv, GEMINI_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } as any,
      { waitUntil: () => undefined } as any,
    );

    expect(response.status).toBe(401);
    const body = (await response.json()) as Record<string, unknown>;
    // No key material may ever appear in this response.
    expect(JSON.stringify(body)).not.toMatch(/AIza|api_key|apiKey/);
  });
});
