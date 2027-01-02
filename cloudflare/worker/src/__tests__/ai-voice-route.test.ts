import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetAiKeyCaches, type AiRouteCtx } from "../ai";
import { handleVoiceRoutes, resetVoiceSchemaCache } from "../voice";
import { parseBillingSettings } from "../entitlements";
import { __setWorkerPlanForTests, invalidateWorkerPlan } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_COHORTS } from "../tenant";

// The voice route as a route: who pays, what it refuses, and what it records.
// The AI worker is a stub here, because the property under test is the main
// worker's decision - not the provider's answer.

interface Harness {
  ctx: AiRouteCtx;
  ledger: Map<string, number>;
  /** Bodies the route sent to the AI worker, in order. */
  upstream: any[];
  /** Set the instance's providers the stub reports. */
  providers: string[];
  /** Bodies the route sent to the relay's /prepare. */
  prepared: any[];
}

function harness(options: {
  config?: Record<string, unknown>;
  providers?: string[];
  userId?: string;
  plan?: Record<string, unknown>;
} = {}): Harness {
  const ledger = new Map<string, number>();
  const upstream: any[] = [];
  const providers = options.providers ?? ["google"];

  const binding = {
    async fetch(input: string, init?: RequestInit) {
      const path = String(input).replace("https://osler-ai", "");
      if (path === "/keys/instance") {
        return new Response(JSON.stringify({ providers }), { headers: { "content-type": "application/json" } });
      }
      if (path === "/voice/session") {
        upstream.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            transport: "relay",
            protocol: "gemini-live/1",
            upstreamUrl: "wss://provider.example/session?access_token=secret-token",
            credential: "secret-token",
            ...(options.plan ?? {}),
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
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { headers: { "content-type": "application/json" } });
    },
  };

  const prepared: any[] = [];
  const relay = {
    getByName: () => ({
      fetch: async (input: Request) => {
        if (String(input.url).endsWith("/prepare")) prepared.push(await input.json());
        return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
      },
    }),
  };

  const ctx: AiRouteCtx = {
    request: new Request("https://school.example/v1/ai/voice/session", { method: "POST" }),
    env: { DB: (testEnv as any).DB, AI_SERVICE: binding, AI_WORKER_TOKEN: "test-token-0123456789", VOICE_RELAY: relay },
    session: { user: { id: options.userId ?? "student-1" } },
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
    readConfig: async () => ({
      ai: {
        caps: { instanceUsdPerDay: 8, instanceUsdPerMonth: 120, studentUsdPerDay: 0.25 },
        ...(options.config ?? {}),
      },
    }),
    mcpHost: {} as any,
  };

  ctx.readDailyCounterStrict = ctx.readDailyCounter;

  ctx.sumDailyCountersByDayStrict = ctx.sumDailyCountersByDay;
    ctx.sumDailyCountersStrict = ctx.sumDailyCounters;

  return { ctx, ledger, upstream, providers, prepared };
}

function withBody(ctx: AiRouteCtx, path: string, body: unknown = {}): AiRouteCtx {
  const request = new Request(`https://school.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { ...ctx, request, url: new URL(`https://school.example${path}`) };
}

beforeEach(async () => {
  resetAiKeyCaches();
  resetVoiceSchemaCache();
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS ai_voice_sessions").run().catch(() => undefined);
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS entitlements").run().catch(() => undefined);
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS users").run().catch(() => undefined);
});

afterEach(() => invalidateWorkerPlan());

describe("POST /v1/ai/voice/session", () => {
  it("creates an instance-funded session and hands back what the client needs", async () => {
    const h = harness();
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(response!.status).toBe(200);
    const body = (await response!.json()) as any;

    expect(body.sessionId).toMatch(/^[a-z0-9]{8,}$/);
    expect(body.funding).toBe("instance");
    expect(body.connect.transport).toBe("relay");
    expect(body.connect.url).toContain(`/v1/ai/voice/${body.sessionId}/stream?ticket=`);
    expect(body.connect.url).not.toContain("access_token");
    expect(body.descriptor.inputRate).toBe(16_000);
    expect(body.descriptor.outputRate).toBe(24_000);

    // The provider key never travels to the client, and the instance-funded
    // call carries no student key either.
    expect(JSON.stringify(body)).not.toContain("legacyKey");
    // The provider credential goes to the relay, never to the browser.
    expect(JSON.stringify(body)).not.toContain("secret-token");
    expect(h.upstream).toHaveLength(1);
    expect(h.upstream[0]).toMatchObject({ funding: "instance", feature: "voice", maxSeconds: 600 });
    expect(h.upstream[0].legacyKey).toBeUndefined();
  });

  it("runs the admin's model, not the student's local pick", async () => {
    const h = harness({ config: { voice: { model: "google/gemini-4-live" } } });
    const response = await handleVoiceRoutes(
      withBody(h.ctx, "/v1/ai/voice/session", { model: "google/gemini-2.5-flash-native-audio-preview-12-2025" }),
    );
    expect(response!.status).toBe(200);
    expect(h.upstream[0].model).toBe("google/gemini-4-live");
  });

  it("funds the session from the selected model's provider", async () => {
    // An OpenAI model with an OpenAI key: the route must ask for that provider,
    // not for Google.
    const h = harness({
      providers: ["openai"],
      config: { voice: { model: "openai/gpt-live-1.2", priceMicrosPerMin: 50_000 } },
      plan: { protocol: "openai-live/1", upstreamUrl: "wss://api.openai.com/v1/live/sessions" },
    });
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(response!.status).toBe(200);
    const body = (await response!.json()) as any;
    expect(body.funding).toBe("instance");
    expect(h.upstream[0].model).toBe("openai/gpt-live-1.2");
    expect(h.upstream[0].legacyKey).toBeUndefined();
  });

  it("refuses an OpenAI model on an instance that only has a Google key", async () => {
    const h = harness({
      providers: ["google"],
      config: { voice: { model: "openai/gpt-live-1.2", priceMicrosPerMin: 50_000 } },
    });
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    // No OpenAI key anywhere and no Google legacy column fallback for an OpenAI
    // session: voice is off for this student rather than silently Google.
    expect(response!.status).toBe(403);
    expect(((await response!.json()) as any).code).toBe("ai_off");
    expect(h.upstream).toHaveLength(0);
  });

  it("refuses when the admin turned voice off", async () => {
    const h = harness({ config: { voice: { enabled: false } } });
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(response!.status).toBe(403);
    expect(((await response!.json()) as any).code).toBe("voice_off");
    expect(h.upstream).toHaveLength(0);
  });

  it("refuses when neither the instance nor the student has a key", async () => {
    const h = harness({ providers: [] });
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(response!.status).toBe(403);
    expect(((await response!.json()) as any).code).toBe("ai_off");
    expect(h.upstream).toHaveLength(0);
  });

  it("refuses a session that would cross the instance's voice budget before minting", async () => {
    const h = harness({ config: { voice: { usdPerDay: 1 } } });
    // The worst case for one session is priced up front, so the ceiling is
    // checked against spend that already exists plus what this session could
    // cost.
    h.ledger.set("ai_voice_micros_inst:student-1", 900_000);
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(response!.status).toBe(429);
    expect(((await response!.json()) as any).code).toBe("ai_voice_cap_reached");
    expect(h.upstream).toHaveLength(0);
  });

  it("keeps voice's budget separate from chat's", async () => {
    const h = harness({ config: { voice: { usdPerDay: 5 } } });
    // A day of chat spend does not stop a voice session: they are different
    // budgets on purpose.
    h.ledger.set("ai_cost_micros_inst:student-1", 50_000_000);
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(response!.status).toBe(200);
  });

  it("refuses when the student's voice minutes for the day are spent", async () => {
    const h = harness({ config: { voice: { minutesPerDayPerStudent: 10 } } });
    h.ledger.set("ai_voice_ms_inst:student-1", 10 * 60_000);
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(response!.status).toBe(429);
    expect(((await response!.json()) as any).code).toBe("ai_voice_minutes_reached");
    expect(h.upstream).toHaveLength(0);
  });

  it("lets a paid plan's voice minutes carry a student past the free ceilings", async () => {
    const db = (testEnv as any).DB;
    await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, cohort_id TEXT)").run();
    await db.prepare("INSERT INTO users (id, cohort_id) VALUES ('student-1', NULL)").run();
    await db.prepare(
      `CREATE TABLE entitlements (
        id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
        kind TEXT NOT NULL, item_key TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual',
        note TEXT, granted_by TEXT, granted_at INTEGER NOT NULL, expires_at INTEGER,
        revoked_at INTEGER, revoked_by TEXT)`,
    ).run();
    await db
      .prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, granted_at) VALUES ('e1', 'user', 'student-1', 'plan', 'pro', ?)")
      .bind(Date.now() - 1000)
      .run();
    __setWorkerPlanForTests(
      false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set<string>(), null,
      parseBillingSettings({ plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD / month", voiceMinutesPerDay: 240 }] }),
    );
    const h = harness();
    // Past both free ceilings: 70 of 60 minutes and $1.20 of the $1 student
    // day. The plan's 240 minutes (priced at the instance rate) cover both.
    h.ledger.set("ai_voice_ms_inst:student-1", 70 * 60_000);
    h.ledger.set("ai_voice_micros_inst:student-1", 1_200_000);
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(response!.status).toBe(200);
    expect(h.upstream).toHaveLength(1);
  });

  it("prices a session against its own ceiling, not against a minute of it", async () => {
    const h = harness({
      config: { voice: { maxSecondsPerSession: 1800, priceMicrosPerMin: 50_000, usdPerDay: 5, usdPerDayPerStudent: 2 } },
    });
    // A 30-minute session at $0.05/min is $1.50, inside a $2 student day.
    const ok = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(ok!.status).toBe(200);
    // Spend most of the student's voice day, then the same session no longer
    // fits.
    h.ledger.set("ai_voice_micros_inst:student-1", 1_500_000);
    const refused = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(refused!.status).toBe(429);
    expect(((await refused!.json()) as any).reason).toBe("student_day");
  });

  it("refuses a ceiling the student's voice day cannot pay for at all", async () => {
    // Shipped per-student voice budget is $1/day. A 30-minute session at
    // $0.05/min is $1.50: no honest answer except no, rather than starting a
    // session that overshoots the budget by half again.
    const h = harness({ config: { voice: { maxSecondsPerSession: 1800, priceMicrosPerMin: 50_000 } } });
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    expect(response!.status).toBe(429);
    expect(((await response!.json()) as any).reason).toBe("student_day");
    expect(h.upstream).toHaveLength(0);
  });
});

describe("POST /v1/ai/voice/:id/usage", () => {
  /** Open a session and backdate it, because the close route clamps the
   *  reported duration to how long the session has actually existed - a client
   *  cannot bill for time the session never ran. */
  async function openSession(h: Harness, ageMs = 3_600_000): Promise<string> {
    const response = await handleVoiceRoutes(withBody(h.ctx, "/v1/ai/voice/session", {}));
    const sessionId = ((await response!.json()) as any).sessionId as string;
    await (testEnv as any).DB.prepare("UPDATE ai_voice_sessions SET started_at = started_at - ? WHERE id = ?")
      .bind(ageMs, sessionId)
      .run();
    return sessionId;
  }

  it("records the duration and the cost once, and is idempotent after that", async () => {
    const h = harness();
    const sessionId = await openSession(h);

    const first = await handleVoiceRoutes(withBody(h.ctx, `/v1/ai/voice/${sessionId}/usage`, { durationMs: 480_000 }));
    expect(first!.status).toBe(200);
    const body = (await first!.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.durationMs).toBe(480_000);
    // 8 minutes at $0.023/minute.
    expect(body.costUsd).toBeCloseTo(0.184, 6);
    expect(h.ledger.get("ai_voice_ms_inst:student-1")).toBe(480_000);
    expect(h.ledger.get("ai_voice_calls_inst:student-1")).toBe(1);
    expect(h.ledger.get("ai_voice_micros_inst:student-1")).toBe(Math.round(0.184 * 1_000_000));

    const second = await handleVoiceRoutes(withBody(h.ctx, `/v1/ai/voice/${sessionId}/usage`, { durationMs: 480_000 }));
    const again = (await second!.json()) as any;
    expect(again.alreadyClosed).toBe(true);
    // Nothing was counted twice.
    expect(h.ledger.get("ai_voice_ms_inst:student-1")).toBe(480_000);
    expect(h.ledger.get("ai_voice_calls_inst:student-1")).toBe(1);
  });

  it("clamps a reported duration to the ceiling the session was priced for", async () => {
    const h = harness({ config: { voice: { maxSecondsPerSession: 60 } } });
    const sessionId = await openSession(h);
    const response = await handleVoiceRoutes(withBody(h.ctx, `/v1/ai/voice/${sessionId}/usage`, { durationMs: 9_999_999 }));
    expect(((await response!.json()) as any).durationMs).toBe(60_000);
  });

  it("will not close another student's session", async () => {
    const h = harness();
    const sessionId = await openSession(h);
    const other = { ...h.ctx, session: { user: { id: "student-2" } } };
    const response = await handleVoiceRoutes(withBody(other, `/v1/ai/voice/${sessionId}/usage`, { durationMs: 1_000 }));
    expect(response!.status).toBe(404);
    expect(h.ledger.get("ai_voice_ms_inst:student-1")).toBeUndefined();
  });
});
