import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetAiKeyCaches, type AiRouteCtx } from "../ai";
import { handleDecisionsGrading, type DecisionsCtx } from "../ai-decisions";
import {
  AI_MODEL_CATALOG,
  AI_PROVIDERS,
  AI_VOICE_MODELS,
  effectiveFeatures,
  readAiSettings,
  validateAiConfig,
} from "../ai-policy";
import { handleVoiceRoutes, resetVoiceSchemaCache } from "../voice";
import { findTool } from "../mcp/tools";
import { MODEL_CATALOG, SUPPORTED_PROVIDERS } from "../../../ai-worker/src/catalog.ts";
import { VOICE_CATALOG } from "../../../ai-worker/src/voice.ts";
import aiWorker from "../../../ai-worker/src/index.ts";

// The admin/provider polish: Decisions grading as an admin-configured
// feature funded student-first through the gateway, voice funded in the same
// order, config saves that refuse models which cannot run, and the effective
// model/source each status endpoint reports.

describe("the catalog mirror cannot drift", () => {
  it("mirrors the AI worker's models, kinds, providers and voice models", () => {
    expect(AI_MODEL_CATALOG.map((m) => [m.id, m.provider, m.kind])).toEqual(
      MODEL_CATALOG.map((m) => [m.id, m.provider, m.kind ?? "chat"]),
    );
    // Peak windows too: the reservation estimate prices from this
    // mirror, so a peak the mirror missed is a cap overshoot.
    expect(AI_MODEL_CATALOG.map((m) => m.peak ?? null)).toEqual(
      MODEL_CATALOG.map((m) => m.peak ?? null),
    );
    expect([...AI_PROVIDERS].sort()).toEqual([...SUPPORTED_PROVIDERS].sort());
    expect(AI_VOICE_MODELS.map((m) => [m.id, m.provider])).toEqual(
      VOICE_CATALOG.map((m) => [m.id, m.provider]),
    );
  });
});

describe("validateAiConfig: a save refuses what cannot run", () => {
  it("accepts a partial section and a valid decisions feature", () => {
    expect(validateAiConfig({})).toEqual({ ok: true });
    expect(validateAiConfig(undefined)).toEqual({ ok: true });
    expect(
      validateAiConfig({
        providers: ["google"],
        features: {
          tutor: { model: "google/gemini-3.5-flash-lite", fallback: ["deepseek/deepseek-flash"] },
          decisions: { enabled: true, model: "google/gemini-decision-2" },
        },
        voice: { model: "google/gemini-4-live" },
        caps: { instanceUsdPerDay: 8, studentUsdPerDay: null },
      }),
    ).toEqual({ ok: true });
  });

  it("rejects an unknown model id", () => {
    const verdict = validateAiConfig({ features: { tutor: { model: "google/gemini-99-ultra" } } });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.errors[0]).toContain("unknown model");
  });

  it("rejects a chat model for decisions grading, and a decision model for chat", () => {
    const chat = validateAiConfig({ features: { decisions: { model: "google/gemini-3.5-flash-lite" } } });
    expect(chat.ok).toBe(false);
    if (!chat.ok) expect(chat.errors[0]).toContain("cannot grade on the Decisions API");
    const decision = validateAiConfig({ features: { grade: { model: "google/gemini-decision-2" } } });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.errors[0]).toContain("cannot chat");
  });

  it("rejects bad fallback chains: unknown, wrong kind, repeated", () => {
    for (const fallback of [
      ["nope/model"],
      ["google/gemini-decision-2"],
      ["deepseek/deepseek-flash", "deepseek/deepseek-flash"],
      ["google/gemini-3.5-flash-lite"],
    ]) {
      const verdict = validateAiConfig({
        features: { tutor: { model: "google/gemini-3.5-flash-lite", fallback } },
      });
      expect(verdict.ok).toBe(false);
    }
  });

  it("rejects unknown providers, features and voice models", () => {
    expect(validateAiConfig({ providers: ["anthropic"] }).ok).toBe(false);
    expect(validateAiConfig({ studentKeyProviders: ["google", "google"] }).ok).toBe(false);
    expect(validateAiConfig({ features: { summarise: { model: "google/gemini-3.5-flash-lite" } } }).ok).toBe(false);
    expect(validateAiConfig({ voice: { model: "google/gemini-9-live" } }).ok).toBe(false);
    expect(validateAiConfig({ caps: { instanceUsdPerDay: -5 } }).ok).toBe(false);
  });

  it("is enforced on the MCP update_config save path too", async () => {
    const tool = findTool("update_config")!;
    await expect(
      tool.run({ scope: "admin" } as any, {
        config: { ai: { features: { decisions: { model: "openai/gpt-6-luna" } } } },
      }),
    ).rejects.toThrow(/Invalid ai config/);
    let saved: unknown = null;
    const result = await tool.run(
      // humanApprovalPregranted: the in-panel assistant confirm path;
      // a bare MCP token parks instead (mcp-update-config-gate.test.ts).
      { scope: "admin", humanApprovalPregranted: true, putConfig: async (cfg: unknown) => { saved = cfg; }, audit: async () => undefined } as any,
      { config: { ai: { features: { decisions: { model: "google/gemini-decision-2" } } } } },
    );
    expect(result).toEqual({ ok: true });
    expect(saved).toBeTruthy();
  });
});

describe("effectiveFeatures: student first, then instance", () => {
  const settings = readAiSettings({});

  it("defaults decisions to the decision model and reports each source", () => {
    const features = effectiveFeatures(settings, {
      studentProviders: ["google"],
      instanceProviders: ["google"],
    });
    const decisions = features.find((f) => f.feature === "decisions")!;
    expect(decisions.model).toBe("google/gemini-decision-2");
    expect(decisions.kind).toBe("decision");
    expect(decisions.funding).toBe("student");
    expect(decisions.source).toBe("student_key");
    const voice = features.find((f) => f.feature === "voice")!;
    expect(voice.funding).toBe("student");
  });

  it("falls back to the instance key, then to off", () => {
    const instance = effectiveFeatures(settings, { instanceProviders: ["google"] });
    expect(instance.find((f) => f.feature === "tutor")!.source).toBe("instance_key");
    const off = effectiveFeatures(settings, {});
    expect(off.every((f) => f.funding === "off" && f.source === "none")).toBe(true);
  });

  it("names the legacy column when it is the key that would be spent", () => {
    const features = effectiveFeatures(settings, {
      instanceProviders: ["google"],
      hasLegacyGeminiKey: true,
    });
    expect(features.find((f) => f.feature === "decisions")!.source).toBe("legacy_student_key");
    expect(features.find((f) => f.feature === "voice")!.source).toBe("legacy_student_key");
  });

  it("does not spend a student key for a provider the admin disallowed", () => {
    const restricted = readAiSettings({ studentKeyProviders: ["deepseek"] });
    const features = effectiveFeatures(restricted, {
      studentProviders: ["google"],
      instanceProviders: ["google"],
      hasLegacyGeminiKey: true,
    });
    expect(features.find((f) => f.feature === "decisions")!.funding).toBe("instance");
  });

  it("is off for a provider the admin neither offers nor opens to student keys", () => {
    const closed = readAiSettings({ providers: ["deepseek"], studentKeyProviders: ["deepseek"] });
    const features = effectiveFeatures(closed, {
      studentProviders: ["google"],
      instanceProviders: ["google"],
      hasLegacyGeminiKey: true,
    });
    expect(features.find((f) => f.feature === "decisions")!.funding).toBe("off");
  });
});

/* ── Decisions grading through the gateway ─────────────────────────────── */

interface DecisionsHarness {
  ctx: DecisionsCtx;
  ledger: Map<string, number>;
  upstream: any[];
  settle: () => Promise<void>;
}

function decisionsHarness(opts: {
  config?: Record<string, unknown>;
  studentProviders?: string[];
  instanceProviders?: string[];
  legacyKey?: string | null;
  ledger?: Record<string, number>;
  upstreamStatus?: number;
} = {}): DecisionsHarness {
  const ledger = new Map(Object.entries(opts.ledger ?? {}));
  const upstream: any[] = [];
  const waits: Promise<unknown>[] = [];
  const binding = {
    async fetch(input: string, init?: RequestInit) {
      const path = String(input).replace("https://osler-ai", "");
      if (path.startsWith("/keys/instance")) {
        return Response.json({ providers: opts.instanceProviders ?? ["google"] });
      }
      if (path.startsWith("/keys/user")) {
        return Response.json({ providers: opts.studentProviders ?? [] });
      }
      if (path === "/decisions") {
        upstream.push(JSON.parse(String(init?.body ?? "{}")));
        const status = opts.upstreamStatus ?? 200;
        if (status !== 200) {
          return Response.json({ error: { code: "permission_denied", message: "key refused" } }, { status });
        }
        return new Response(JSON.stringify({ answers: { c0: { probability: 0.9 } } }), {
          headers: {
            "content-type": "application/json",
            "x-osler-ai-usage": JSON.stringify({ input: 600, output: 0, cachedInput: 0, costUsd: 0.00006 }),
          },
        });
      }
      return Response.json({ ok: true });
    },
  };
  const ctx: DecisionsCtx = {
    env: { AI_SERVICE: binding, AI_WORKER_TOKEN: "test-token-0123456789", DB: (testEnv as any).DB },
    userId: "student-1",
    settings: readAiSettings(opts.config ?? {}),
    body: { input: "question…", questions: { c0: { type: "noul" } }, model: "caller-picked-variant" },
    legacyKey: opts.legacyKey ?? null,
    gatewayBase: "https://generativelanguage.googleapis.com/v1beta",
    origin: "https://school.example",
    log: { warn() {}, error() {}, info() {} },
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    readDailyCounter: async (_env, name) => ledger.get(name) ?? 0,
    sumDailyCounters: async (_env, prefix) => {
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return total;
    },
    sumDailyCountersByDay: async (_env, prefix) => {
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return new Map([[new Date().toISOString().slice(0, 10), total]]);
    },
    bumpDailyCounter: async (_env, name, delta) => {
      ledger.set(name, (ledger.get(name) ?? 0) + delta);
    },
    waitUntil: (promise) => {
      waits.push(promise);
    },
  };
  ctx.readDailyCounterStrict = ctx.readDailyCounter;
  ctx.sumDailyCountersByDayStrict = ctx.sumDailyCountersByDay;
    ctx.sumDailyCountersStrict = ctx.sumDailyCounters;
  return { ctx, ledger, upstream, settle: async () => { await Promise.all(waits); } };
}

describe("Decisions grading funding, ledger and caps", () => {
  beforeEach(() => resetAiKeyCaches());

  it("spends the student's legacy key before the instance's, and ledgers it as their own", async () => {
    const h = decisionsHarness({ legacyKey: "student-legacy-key", instanceProviders: ["google"] });
    const response = await handleDecisionsGrading(h.ctx);
    await h.settle();
    expect(response.status).toBe(200);
    expect(h.upstream).toHaveLength(1);
    expect(h.upstream[0]).toMatchObject({
      funding: "student",
      feature: "decisions",
      model: "google/gemini-decision-2",
      legacyKey: "student-legacy-key",
    });
    expect(h.ledger.get("ai_calls_own:student-1")).toBe(1);
    expect(h.ledger.get("ai_tokens_own:student-1")).toBe(600);
    expect(h.ledger.get("ai_cost_micros_inst:student-1")).toBeUndefined();
  });

  it("spends a gateway student key before the instance's", async () => {
    const h = decisionsHarness({ studentProviders: ["google"], instanceProviders: ["google"] });
    const response = await handleDecisionsGrading(h.ctx);
    await h.settle();
    expect(response.status).toBe(200);
    expect(h.upstream[0].funding).toBe("student");
    expect(h.upstream[0].legacyKey).toBeUndefined();
  });

  it("falls back to the instance key and writes the instance ledger", async () => {
    const h = decisionsHarness({ instanceProviders: ["google"] });
    const response = await handleDecisionsGrading(h.ctx);
    await h.settle();
    expect(response.status).toBe(200);
    expect(h.upstream[0].funding).toBe("instance");
    expect(h.ledger.get("ai_calls_inst:student-1")).toBe(1);
    expect(h.ledger.get("ai_tokens_inst:student-1")).toBe(600);
    expect(h.ledger.get("ai_cost_micros_inst:student-1")).toBe(60);
  });

  it("refuses instance-funded grading at the cap before any upstream call, as a 429 the client falls back on", async () => {
    // Another student's spend fills the instance day cap, so the refusal is
    // the cap and not this student's own allowance.
    const h = decisionsHarness({
      instanceProviders: ["google"],
      ledger: { "ai_cost_micros_inst:student-2": 8_000_000 },
    });
    const response = await handleDecisionsGrading(h.ctx);
    expect(response.status).toBe(429);
    const body = (await response.json()) as any;
    expect(body.code).toBe("ai_cap_reached");
    // The classifier reads "api key" as a refused key before it reads the
    // status; a cap refusal must not contain it or grading fails outright.
    expect(JSON.stringify(body)).not.toMatch(/api key|credential|permission/i);
    expect(h.upstream).toHaveLength(0);
  });

  it("lets the student's own key grade at the same moment the instance is capped", async () => {
    const h = decisionsHarness({
      legacyKey: "student-legacy-key",
      instanceProviders: ["google"],
      ledger: { "ai_cost_micros_inst:student-1": 8_000_000 },
    });
    const response = await handleDecisionsGrading(h.ctx);
    expect(response.status).toBe(200);
    expect(h.upstream[0].funding).toBe("student");
  });

  it("answers unavailable (text-model fallback) when no key can fund it or the feature is off", async () => {
    const noKey = decisionsHarness({ instanceProviders: [] });
    expect((await handleDecisionsGrading(noKey.ctx)).status).toBe(404);
    const off = decisionsHarness({
      instanceProviders: ["google"],
      config: { features: { decisions: { enabled: false } } },
    });
    expect((await handleDecisionsGrading(off.ctx)).status).toBe(404);
    expect(off.upstream).toHaveLength(0);
  });

  it("passes a student-funded refusal through, but hides an instance-funded one behind unavailable", async () => {
    const student = decisionsHarness({ legacyKey: "bad-key", upstreamStatus: 403 });
    expect((await handleDecisionsGrading(student.ctx)).status).toBe(403);
    const instance = decisionsHarness({ instanceProviders: ["google"], upstreamStatus: 403 });
    expect((await handleDecisionsGrading(instance.ctx)).status).toBe(404);
  });
});

/* ── The AI worker's /decisions seam ───────────────────────────────────── */

describe("AI worker POST /decisions", () => {
  const env = () => ({
    DB: (testEnv as any).DB,
    AI_WORKER_TOKEN: "test-token-0123456789",
    AI_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64url"),
  });
  const request = (body: unknown) =>
    new Request("https://osler-ai/decisions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-osler-ai-token": "test-token-0123456789",
        "x-osler-ai-contract": "1",
      },
      body: JSON.stringify(body),
    });

  afterEach(() => vi.restoreAllMocks());

  it("pins the catalog model, sends the payer's key in a header, and prices usage", async () => {
    let seen: { url: string; headers: Headers; body: any } | null = null;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen = { url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
      return Response.json({ answers: {}, usage: { total_input_tokens: 600 } });
    });
    const response = await aiWorker.fetch(
      request({
        userId: "student-1",
        funding: "student",
        feature: "decisions",
        model: "google/gemini-decision-2",
        legacyKey: "student-legacy-key",
        body: { input: "…", questions: { c0: { type: "noul" } }, model: "caller-picked-variant" },
      }),
      env() as any,
    );
    expect(response.status).toBe(200);
    expect(seen!.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(seen!.headers.get("x-goog-api-key")).toBe("student-legacy-key");
    expect(seen!.body.model).toBe("gemini-decision-2");
    const usage = JSON.parse(response.headers.get("x-osler-ai-usage")!);
    expect(usage.input).toBe(600);
    expect(usage.costUsd).toBeCloseTo(0.00006, 9);
  });

  it("refuses a chat model and a funding source with no key", async () => {
    const chat = await aiWorker.fetch(
      request({
        userId: "student-1",
        funding: "instance",
        feature: "decisions",
        model: "google/gemini-3.5-flash-lite",
        body: { input: "…", questions: { c0: { type: "noul" } } },
      }),
      env() as any,
    );
    expect(chat.status).toBe(400);
    const noKey = await aiWorker.fetch(
      request({
        userId: "student-with-no-key",
        funding: "student",
        feature: "decisions",
        model: "google/gemini-decision-2",
        body: { input: "…", questions: { c0: { type: "noul" } } },
      }),
      env() as any,
    );
    expect(noKey.status).toBe(409);
  });
});

/* ── Voice: student first ──────────────────────────────────────────────── */

function voiceHarness(opts: {
  instanceProviders?: string[];
  studentProviders?: string[];
  config?: Record<string, unknown>;
} = {}) {
  const upstream: any[] = [];
  const binding = {
    async fetch(input: string, init?: RequestInit) {
      const path = String(input).replace("https://osler-ai", "");
      if (path.startsWith("/keys/instance")) return Response.json({ providers: opts.instanceProviders ?? ["google"] });
      if (path.startsWith("/keys/user")) return Response.json({ providers: opts.studentProviders ?? [] });
      if (path === "/voice/session") {
        upstream.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({
          transport: "relay",
          protocol: "gemini-live/1",
          upstreamUrl: "wss://provider.example/session?access_token=secret",
          descriptor: {
            provider: "google",
            model: "google/gemini-4-live",
            modelId: "gemini-4-live",
            voice: "Charon",
            inputRate: 16_000,
            outputRate: 24_000,
            transcripts: "opt-in",
            maxSeconds: 600,
          },
          expiresAt: "2026-12-21T00:20:00.000Z",
        });
      }
      return Response.json({ ok: true });
    },
  };
  const relay = {
    getByName: () => ({ fetch: async () => Response.json({ ok: true }) }),
  };
  const ledger = new Map<string, number>();
  const ctx: AiRouteCtx = {
    request: new Request("https://school.example/v1/ai/voice/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "google/gemini-2.5-flash-native-audio-preview-12-2025" }),
    }),
    env: { DB: (testEnv as any).DB, AI_SERVICE: binding, AI_WORKER_TOKEN: "test-token-0123456789", VOICE_RELAY: relay },
    session: { user: { id: "student-1" } },
    url: new URL("https://school.example/v1/ai/voice/session"),
    origin: "https://school.example",
    log: { warn() {}, error() {}, info() {} },
    isAdmin: false,
    ip: "203.0.113.9",
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    readJson: (request: Request) => request.json() as Promise<any>,
    rateLimit: () => true,
    rateLimitUser: () => true,
    readDailyCounter: async (_env, name) => ledger.get(name) ?? 0,
    bumpDailyCounter: async (_env, name, delta) => {
      ledger.set(name, (ledger.get(name) ?? 0) + delta);
    },
    sumDailyCounters: async (_env, prefix) => {
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return total;
    },
    sumDailyCountersByDay: async (_env, prefix) => {
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return new Map([[new Date().toISOString().slice(0, 10), total]]);
    },
    auditLog: async () => undefined,
    waitUntil: () => undefined,
    readConfig: async () => ({ ai: { ...(opts.config ?? {}) } }),
    mcpHost: {} as any,
  };
  ctx.readDailyCounterStrict = ctx.readDailyCounter;
  ctx.sumDailyCountersByDayStrict = ctx.sumDailyCountersByDay;
    ctx.sumDailyCountersStrict = ctx.sumDailyCounters;
  return { ctx, upstream };
}

describe("voice funding: the student's key first", () => {
  beforeEach(async () => {
    resetAiKeyCaches();
    resetVoiceSchemaCache();
    const db = (testEnv as any).DB;
    await db.prepare("DROP TABLE IF EXISTS ai_voice_sessions").run().catch(() => undefined);
    await db.prepare("DROP TABLE IF EXISTS users").run().catch(() => undefined);
    await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, gemini_api_key TEXT)").run();
  });

  it("spends the legacy student key even when the instance has one, on the admin's model", async () => {
    await (testEnv as any).DB
      .prepare("INSERT INTO users (id, gemini_api_key) VALUES ('student-1', 'student-legacy-key')")
      .run();
    const h = voiceHarness({ instanceProviders: ["google"] });
    const response = await handleVoiceRoutes(h.ctx);
    expect(response!.status).toBe(200);
    expect(((await response!.json()) as any).funding).toBe("student");
    expect(h.upstream[0]).toMatchObject({
      funding: "student",
      model: "google/gemini-4-live",
      legacyKey: "student-legacy-key",
    });
  });

  it("spends a gateway student key before the instance's", async () => {
    const h = voiceHarness({ instanceProviders: ["google"], studentProviders: ["google"] });
    const response = await handleVoiceRoutes(h.ctx);
    expect(response!.status).toBe(200);
    expect(h.upstream[0].funding).toBe("student");
    expect(h.upstream[0].legacyKey).toBeUndefined();
  });

  it("falls back to the instance key when the student has none", async () => {
    const h = voiceHarness({ instanceProviders: ["google"] });
    const response = await handleVoiceRoutes(h.ctx);
    expect(response!.status).toBe(200);
    expect(((await response!.json()) as any).funding).toBe("instance");
    expect(h.upstream[0].legacyKey).toBeUndefined();
  });
});
