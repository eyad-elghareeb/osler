import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker, { encryptField } from "../index";

const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

describe("Gemini encryption configuration", () => {
  it("never stores a sensitive field as plaintext when the key is missing", async () => {
    await expect(encryptField("user-api-key")).rejects.toThrow("GEMINI_ENCRYPTION_KEY is required");
    await expect(encryptField("user-api-key", encryptionKey)).resolves.not.toBe("user-api-key");
  });

  it("rejects non-local Worker requests when the encryption key is missing", async () => {
    const request = new Request("https://school.example/v1/health", {
      headers: { Origin: "http://localhost:3000" },
    });
    const response = await worker.fetch(
      request,
      { ...env, GEMINI_ENCRYPTION_KEY: undefined } as any,
      { waitUntil: () => undefined } as any,
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: "GEMINI_ENCRYPTION_KEY is required outside local development",
    });
  });

  it("allows a loopback local Worker to run without the encryption key", async () => {
    const request = new Request("http://localhost:8787/v1/health", {
      headers: { Origin: "http://localhost:3000" },
    });
    const response = await worker.fetch(
      request,
      { ...env, GEMINI_ENCRYPTION_KEY: undefined } as any,
      { waitUntil: () => undefined } as any,
    );

    expect(response.status).toBe(200);
  });
});
