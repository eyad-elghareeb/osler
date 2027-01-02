import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env as testEnv } from "cloudflare:test";
import aiWorker from "../../../ai-worker/src/index.ts";
import { resetAiKeyCaches, type AiRouteCtx } from "../ai";
import { handleDecisionsGrading, type DecisionsCtx } from "../ai-decisions";
import { estimateCostMicros, readAiSettings, validateAiConfig } from "../ai-policy";
import { handleVoiceRoutes, resetVoiceSchemaCache } from "../voice";

/**
 * Security round 3 (AI): residuals the earlier rounds left at the seams.
 *
 *  - The voice seam honoured a student's legacy Gemini key for ANY
 *    funding and ANY provider, so an OpenAI voice model (reachable via
 *    the legacy live-token shim, which sends the legacy key with the
 *    admin's configured model) received the Gemini key as its Bearer
 *    credential, and an instance-funded session could spend a student's
 *    key. Decisions already gated both; voice now does too.
 *  - Funding defaulted to "instance" for any spelling that was not
 *    exactly "student", so a malformed envelope billed the instance
 *    instead of refusing.
 *  - The direct legacy Decisions path returned the provider's error
 *    body verbatim, key echo included; the gateway path sanitized.
 *  - A chat feature saved with maxTokens 0 reserved zero output tokens
 *    while the AI worker clamped the call to a 2,048-token fallback,
 *    and the reservation estimate ignored DeepSeek's peak multiplier,
 *    so parallel instance-funded calls could overshoot the caps the
 *    reservation exists to serialize.
 *  - Voice minutes were read non-strictly: a ledger failure read as
 *    zero minutes used and minted past the daily minute ceiling.
 */

const aiEnv = () => ({
  DB: (testEnv as any).DB,
  AI_WORKER_TOKEN: "test-token-0123456789",
  AI_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64url"),
});

const seamRequest = (path: string, body: unknown, method = "POST") =>
  new Request(`https://osler-ai${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-osler-ai-token": "test-token-0123456789",
      "x-osler-ai-contract": "1",
    },
    body: JSON.stringify(body),
  });

afterEach(() => vi.restoreAllMocks());

describe("voice legacy key scope at the AI seam", () => {
  it("never sends a legacy Gemini key to an OpenAI voice model", async () => {
    let fetched = false;
    vi.stubGlobal("fetch", async () => {
      fetched = true;
      return Response.json({ name: "token" });
    });
    const response = await aiWorker.fetch(
      seamRequest("/voice/session", {
        userId: "student-r3-voice",
        funding: "student",
        feature: "voice",
        model: "openai/gpt-live-1.2",
        maxSeconds: 600,
        legacyKey: "gemini-legacy-secret",
      }),
      aiEnv() as any,
    );
    const text = await response.text();
    expect(response.status).toBe(409);
    expect(text).not.toContain("gemini-legacy-secret");
    expect(fetched).toBe(false);
  });

  it("never spends a legacy student key on an instance-funded session", async () => {
    const presented: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      presented.push(new Headers(init.headers).get("x-goog-api-key"));
      return Response.json({ name: "auth_tokens/abc" });
    });
    const response = await aiWorker.fetch(
      seamRequest("/voice/session", {
        userId: "student-r3-voice-2",
        funding: "instance",
        feature: "voice",
        model: "google/gemini-4-live",
        maxSeconds: 600,
        legacyKey: "gemini-legacy-secret",
      }),
      aiEnv() as any,
    );
    // Whether or not an instance Google key is stored, the legacy key
    // must never be the one presented to Google on instance funding.
    expect(presented).not.toContain("gemini-legacy-secret");
    expect([200, 409, 502]).toContain(response.status);
  });
});

describe("funding is an exact enum at the AI seam", () => {
  it.each(["Student", "STUDENT", "bogus", "", null])(
    "refuses chat funding %s instead of billing the instance",
    async (funding) => {
      let fetched = false;
      vi.stubGlobal("fetch", async () => {
        fetched = true;
        return Response.json({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      });
      const response = await aiWorker.fetch(
        seamRequest("/chat", {
          userId: "student-r3-funding",
          funding,
          feature: "tutor",
          provider: "google",
          model: "google/gemini-3.5-flash-lite",
          body: { messages: [{ role: "user", content: "hi" }], max_tokens: 10 },
          stream: false,
          gateway: null,
          cache: { enabled: false },
          logPayloads: false,
        }),
        aiEnv() as any,
      );
      expect(response.status).toBe(400);
      expect(fetched).toBe(false);
    },
  );

  it("refuses decisions and voice funding that is not exact", async () => {
    let fetched = false;
    vi.stubGlobal("fetch", async () => {
      fetched = true;
      return Response.json({ name: "auth_tokens/abc" });
    });
    const decisions = await aiWorker.fetch(
      seamRequest("/decisions", {
        userId: "student-r3-funding",
        funding: "Instance",
        feature: "decisions",
        model: "google/gemini-decision-2",
        body: { input: "answer", questions: { c0: { type: "noul" } } },
      }),
      aiEnv() as any,
    );
    expect(decisions.status).toBe(400);
    const voice = await aiWorker.fetch(
      seamRequest("/voice/session", {
        userId: "student-r3-funding",
        funding: "own",
        feature: "voice",
        model: "google/gemini-4-live",
        maxSeconds: 600,
      }),
      aiEnv() as any,
    );
    expect(voice.status).toBe(400);
    expect(fetched).toBe(false);
  });
});

describe("legacy Decisions error sanitisation", () => {
  beforeEach(() => resetAiKeyCaches());

  it("strips the student's key from a direct provider error body", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({ error: { message: "API key not valid: gemini-legacy-secret (gemini-legacy-secret)" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      ));
    const ledger = new Map<string, number>();
    const ctx = {
      env: { DB: (testEnv as any).DB },
      userId: "student-r3-decisions",
      settings: readAiSettings({}),
      body: { input: "answer", questions: { c0: { type: "noul" } } },
      legacyKey: "gemini-legacy-secret",
      gatewayBase: "https://generativelanguage.googleapis.com/v1beta",
      origin: "https://school.example",
      log: { warn() {}, error() {}, info() {} },
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      readDailyCounter: async (_env: any, name: string) => ledger.get(name) ?? 0,
      readDailyCounterStrict: async (_env: any, name: string) => ledger.get(name) ?? 0,
      sumDailyCounters: async () => 0,
      sumDailyCountersByDay: async () => new Map(),
      sumDailyCountersByDayStrict: async () => new Map(),
      bumpDailyCounter: async (_env: any, name: string, delta: number) => {
        ledger.set(name, (ledger.get(name) ?? 0) + delta);
      },
      waitUntil: () => undefined,
    } as unknown as DecisionsCtx;
    const response = await handleDecisionsGrading(ctx);
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(text).not.toContain("gemini-legacy-secret");
    expect(text).toContain("[redacted]");
  });
});

describe("reservation estimate honesty", () => {
  it("prices DeepSeek peak windows at the peak multiplier", () => {
    // Monday 2027-01-04 02:00 UTC is inside the 01:00-04:00 weekday
    // peak; Saturday 2027-01-02 02:00 UTC is not.
    const peak = estimateCostMicros(
      ["deepseek/deepseek-flash"], 100_000, 10_000, undefined,
      new Date("2027-01-04T02:00:00Z"),
    );
    const offPeak = estimateCostMicros(
      ["deepseek/deepseek-flash"], 100_000, 10_000, undefined,
      new Date("2027-01-02T02:00:00Z"),
    );
    expect(offPeak).toBeGreaterThan(0);
    expect(peak).toBe(offPeak * 2);
  });

  it("a chat feature's maxTokens 0 reads as its default, never zero output", () => {
    const settings = readAiSettings({ features: { tutor: { maxTokens: 0 } } });
    expect(settings.features.tutor.maxTokens).toBe(1_024);
    // Decisions legitimately carries 0: it has no output tokens.
    expect(settings.features.decisions.maxTokens).toBe(0);
  });

  it("config validation refuses maxTokens 0 for a chat feature", () => {
    const verdict = validateAiConfig({ features: { tutor: { maxTokens: 0 } } });
    expect(verdict.ok).toBe(false);
    const decisions = validateAiConfig({ features: { decisions: { maxTokens: 0 } } });
    expect(decisions.ok).toBe(true);
  });
});

describe("voice minutes fail closed", () => {
  beforeEach(async () => {
    resetAiKeyCaches();
    resetVoiceSchemaCache();
    await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS ai_voice_sessions").run().catch(() => undefined);
    await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS users").run().catch(() => undefined);
  });

  it("refuses to mint when the minutes ledger cannot be read", async () => {
    const upstream: any[] = [];
    const binding = {
      async fetch(input: string, init?: RequestInit) {
        const path = String(input).replace("https://osler-ai", "");
        if (path === "/keys/instance") return Response.json({ providers: ["google"] });
        if (path === "/keys/user") return Response.json({ providers: [] });
        if (path === "/voice/session") {
          upstream.push(JSON.parse(String(init?.body ?? "{}")));
          return Response.json({
            transport: "relay",
            protocol: "gemini-live/1",
            upstreamUrl: "wss://provider.example/session?access_token=secret-token",
            descriptor: { provider: "google", model: "google/gemini-4-live", modelId: "gemini-4-live", voice: "Charon", inputRate: 16_000, outputRate: 24_000, transcripts: "opt-in", maxSeconds: 600 },
            expiresAt: "2026-12-21T00:20:00.000Z",
          });
        }
        return Response.json({ ok: true });
      },
    };
    const relay = {
      getByName: () => ({ fetch: async () => Response.json({ ok: true }) }),
    };
    const strict = async (_env: any, name: string) => {
      if (name.startsWith("ai_voice_ms_")) throw new Error("ledger down");
      return 0;
    };
    const request = new Request("https://school.example/v1/ai/voice/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const ctx = {
      request,
      env: { DB: (testEnv as any).DB, AI_SERVICE: binding, AI_WORKER_TOKEN: "test-token-0123456789", VOICE_RELAY: relay },
      session: { user: { id: "student-r3-voice-minutes" } },
      url: new URL("https://school.example/v1/ai/voice/session"),
      origin: "https://school.example",
      log: { warn() {}, error() {}, info() {} },
      isAdmin: false,
      ip: "203.0.113.9",
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      readJson: (req: Request) => req.json() as Promise<any>,
      rateLimit: () => true,
      rateLimitUser: () => true,
      // The non-strict read answers zero, as the best-effort bump/read
      // pair does on a D1 failure; the strict read tells the truth.
      readDailyCounter: async () => 0,
      readDailyCounterStrict: strict,
      readDailyCountersStrict: async (_env: any, names: readonly string[]) =>
        Promise.all(names.map((name) => strict(_env, name))),
      bumpDailyCounter: async () => undefined,
      sumDailyCounters: async () => 0,
      sumDailyCountersStrict: async () => 0,
      sumDailyCountersByDay: async () => new Map([[new Date().toISOString().slice(0, 10), 0]]),
      sumDailyCountersByDayStrict: async () => new Map([[new Date().toISOString().slice(0, 10), 0]]),
      auditLog: async () => undefined,
      waitUntil: () => undefined,
      readConfig: async () => ({ ai: {} }),
      mcpHost: {} as any,
    } as unknown as AiRouteCtx;
    const response = await handleVoiceRoutes(ctx);
    expect(response!.status).toBe(503);
    expect(upstream).toHaveLength(0);
  });
});
