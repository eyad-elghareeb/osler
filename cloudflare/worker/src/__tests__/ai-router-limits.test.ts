import { describe, expect, it } from "vitest";
import {
  allowanceChecks,
  featureConfig,
  readAiSettings,
  validateAiConfig,
} from "../ai-policy";
import { usageFromProvider } from "../ai-usage";
import { checkInstanceAllowance, recordUsage } from "../ai";

// The router's limits, as Eyad's roadmap named them: a per-feature daily
// allowance must count that feature's own spend (not every feature's), the
// global per-student allowance must still bind across features, and the
// token ledger must keep input, output, cached input and the feature apart
// so the settings screens can show what was actually spent where.

describe("per-feature allowance resolution", () => {
  it("keeps the global ceiling global and the feature ceiling on the feature", () => {
    const settings = readAiSettings({
      defaultAllowance: { tokensPerDay: 60_000, usdPerDay: 0.25 },
      features: { grade: { allowance: { tokensPerDay: 5_000, usdPerDay: 0.1 } } },
    });
    expect(allowanceChecks(settings, featureConfig(settings, "grade"))).toEqual({
      global: { tokensPerDay: 60_000, usdPerDay: 0.25 },
      feature: { tokensPerDay: 5_000, usdPerDay: 0.1 },
    });
    // A feature with no override has no second ceiling.
    expect(allowanceChecks(settings, featureConfig(settings, "tutor")).feature).toBeNull();
  });

  it("fills a partial feature allowance from the instance default, not the factory default", () => {
    const settings = readAiSettings({
      defaultAllowance: { tokensPerDay: 90_000, usdPerDay: 2 },
      features: { grade: { allowance: { tokensPerDay: 5_000 } } },
    });
    expect(featureConfig(settings, "grade")?.allowance).toEqual({ tokensPerDay: 5_000, usdPerDay: 2 });
  });

  it("treats a zero own-key rate limit as the default, and refuses it at save time", () => {
    // 0 used to refuse every own-key call: the custom limiter compared
    // count 1 <= cap 0. Disabling own keys is studentKeyProviders' job.
    expect(readAiSettings({ studentKeyRateLimitPerMin: 0 }).studentKeyRateLimitPerMin).toBe(20);
    expect(validateAiConfig({ studentKeyRateLimitPerMin: 0 }).ok).toBe(false);
  });
});

describe("per-feature allowance enforcement", () => {
  const settings = readAiSettings({
    defaultAllowance: { tokensPerDay: 60_000, usdPerDay: 0.25 },
    features: { grade: { allowance: { tokensPerDay: 5_000, usdPerDay: 0.1 } } },
  });
  const ctxFor = (counters: Record<string, number>) => ({
    readDailyCounterStrict: async (_env: unknown, name: string) => counters[name] ?? 0,
    readDailyCountersStrict: async (_env: unknown, names: readonly string[]) =>
      names.map((name) => counters[name] ?? 0),
  });

  it("refuses a feature at its own ceiling even when the global total is low", async () => {
    const ctx = ctxFor({
      "ai_tokens_inst:u1": 4_900,
      "ai_cost_micros_inst:u1": 10_000,
      "ai_feat_tokens_inst:grade:u1": 4_900,
      "ai_feat_cost_micros_inst:grade:u1": 10_000,
    });
    const verdict = await checkInstanceAllowance(ctx as never, {}, "u1", settings, "grade", null, 200, 1_000);
    expect(verdict.over).toBe(true);
    expect(verdict.scope).toBe("feature");
    expect(verdict.reason).toBe("tokens");
  });

  it("does not let another feature's spend eat this feature's ceiling", async () => {
    // Tutor spent 50k of the 60k global; grade itself spent nothing, so a
    // small grade call fits both ceilings. The old check compared grade's
    // 5k allowance against the 50k global total and refused it.
    const ctx = ctxFor({
      "ai_tokens_inst:u1": 50_000,
      "ai_cost_micros_inst:u1": 100_000,
      "ai_feat_tokens_inst:grade:u1": 0,
      "ai_feat_cost_micros_inst:grade:u1": 0,
    });
    const verdict = await checkInstanceAllowance(ctx as never, {}, "u1", settings, "grade", null, 200, 1_000);
    expect(verdict.over).toBe(false);
  });

  it("still refuses at the global ceiling across features", async () => {
    const ctx = ctxFor({
      "ai_tokens_inst:u1": 59_900,
      "ai_cost_micros_inst:u1": 100_000,
      "ai_feat_tokens_inst:grade:u1": 0,
      "ai_feat_cost_micros_inst:grade:u1": 0,
    });
    const verdict = await checkInstanceAllowance(ctx as never, {}, "u1", settings, "grade", null, 200, 1_000);
    expect(verdict.over).toBe(true);
    expect(verdict.scope).toBe("global");
  });
});

describe("token ledger shape", () => {
  it("records input, output, cached input and the feature beside the totals", async () => {
    const entries: Array<readonly [string, number]> = [];
    const pending: Array<Promise<unknown>> = [];
    const ctx = {
      env: {},
      bumpDailyCounter: async () => undefined,
      bumpDailyCounters: async (_env: unknown, batch: Array<readonly [string, number]>) => {
        entries.push(...batch);
      },
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    };
    recordUsage(ctx as never, "instance", "u1", { input: 900, output: 400, cachedInput: 500, costUsd: 0.01 }, "explain");
    await Promise.all(pending);
    const byName = new Map(entries);
    expect(byName.get("ai_tokens_inst:u1")).toBe(1_300);
    expect(byName.get("ai_in_tokens_inst:u1")).toBe(900);
    expect(byName.get("ai_out_tokens_inst:u1")).toBe(400);
    expect(byName.get("ai_cached_tokens_inst:u1")).toBe(500);
    expect(byName.get("ai_feat_tokens_inst:explain:u1")).toBe(1_300);
    expect(byName.get("ai_feat_cost_micros_inst:explain:u1")).toBe(10_000);
    // The per-feature rows must sit outside the prefixes the caps and the
    // usage chart sum, or every feature row would double-count there.
    for (const name of byName.keys()) {
      if (name.includes("feat")) {
        expect(name.startsWith("ai_tokens_inst:")).toBe(false);
        expect(name.startsWith("ai_cost_micros_inst:")).toBe(false);
      }
    }
  });
});

describe("provider usage shapes", () => {
  it("reads Gemini's native usageMetadata, thoughts included in output", () => {
    expect(
      usageFromProvider({
        usageMetadata: {
          promptTokenCount: 900,
          candidatesTokenCount: 300,
          thoughtsTokenCount: 100,
          cachedContentTokenCount: 500,
          totalTokenCount: 1_300,
        },
      }),
    ).toEqual({ input: 900, output: 400, cachedInput: 500 });
  });

  it("derives a missing side from total_tokens instead of recording zero", () => {
    expect(usageFromProvider({ usage: { prompt_tokens: 900, total_tokens: 1_300 } })).toEqual({
      input: 900,
      output: 400,
      cachedInput: 0,
    });
    expect(usageFromProvider({ usage: { completion_tokens: 400, total_tokens: 1_300 } })).toEqual({
      input: 900,
      output: 400,
      cachedInput: 0,
    });
  });
});

import { parseDiscoveredModels } from "../../../ai-worker/src/discovery.ts";
import { buildUpstream } from "../../../ai-worker/src/providers.ts";
import { customModelEntry } from "../../../ai-worker/src/catalog.ts";

describe("custom OpenAI-compatible providers (OpenRouter shape)", () => {
  const config = {
    customProviders: [
      {
        id: "openrouter",
        label: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        models: [
          { model: "deepseek/deepseek-chat-v3.1", label: "DeepSeek Chat V3.1", priceIn: 0.27, priceOut: 1.1, contextTokens: 164_000 },
        ],
      },
    ],
    providers: ["google", "openrouter"],
    studentKeyProviders: ["google", "openrouter"],
    features: {
      explain: { model: "openrouter/deepseek/deepseek-chat-v3.1" },
      decisions: { model: "google/gemini-decision-2" },
    },
  };

  it("validates and reads a custom provider beside the built-ins", () => {
    expect(validateAiConfig(config)).toEqual({ ok: true });
    const settings = readAiSettings(config);
    expect(settings.customProviders?.[0].models[0].id).toBe("openrouter/deepseek/deepseek-chat-v3.1");
    expect(featureConfig(settings, "explain")?.model).toBe("openrouter/deepseek/deepseek-chat-v3.1");
  });

  it("refuses a custom provider that collides, points inward, or prices nonsense", () => {
    expect(validateAiConfig({ customProviders: [{ id: "google", label: "G", baseUrl: "https://x.example.com/v1", models: [] }] }).ok).toBe(false);
    expect(validateAiConfig({ customProviders: [{ id: "openrouter", label: "OR", baseUrl: "https://127.0.0.1/v1", models: [] }] }).ok).toBe(false);
    expect(validateAiConfig({ customProviders: [{ id: "openrouter", label: "OR", baseUrl: "http://openrouter.ai/api/v1", models: [] }] }).ok).toBe(false);
    expect(validateAiConfig({
      customProviders: [{ id: "openrouter", label: "OR", baseUrl: "https://openrouter.ai/api/v1", models: [{ model: "a/b", priceIn: -1, priceOut: 1 }] }],
    }).ok).toBe(false);
    // A custom chat model cannot grade Decisions.
    expect(validateAiConfig({ ...config, features: { decisions: { model: "openrouter/deepseek/deepseek-chat-v3.1" } } }).ok).toBe(false);
  });

  it("parses an OpenRouter /models payload into priced rows", () => {
    const models = parseDiscoveredModels({
      data: [
        {
          id: "deepseek/deepseek-chat-v3.1",
          name: "DeepSeek: DeepSeek V3.1",
          context_length: 164_000,
          pricing: { prompt: "0.00000027", completion: "0.0000011", input_cache_read: "0.00000007" },
          top_provider: { max_completion_tokens: 32_768 },
        },
        { id: "openai/gpt-oss-120b:free", name: "GPT OSS (free)", pricing: { prompt: "0", completion: "0" } },
        { name: "no id" },
        { id: "bad/pricing", pricing: { prompt: "soon", completion: "1" } },
      ],
    });
    expect(models).toEqual([
      {
        model: "deepseek/deepseek-chat-v3.1",
        label: "DeepSeek: DeepSeek V3.1",
        priceIn: 0.27,
        priceOut: 1.1,
        priceCachedIn: 0.07,
        contextTokens: 164_000,
        maxOutputTokens: 32_768,
      },
      { model: "openai/gpt-oss-120b:free", label: "GPT OSS (free)", priceIn: 0, priceOut: 0 },
    ]);
  });

  it("builds the upstream call against the custom base with the bare model name", () => {
    const entry = customModelEntry({
      id: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1/",
      model: { model: "deepseek/deepseek-chat-v3.1", label: "DeepSeek", priceIn: 0.27, priceOut: 1.1 },
    });
    expect(entry?.id).toBe("openrouter/deepseek/deepseek-chat-v3.1");
    const built = buildUpstream(entry!, { body: { messages: [] }, stream: true, gateway: { accountId: "a", id: "g" } });
    // A custom base is the destination itself; the gateway compat endpoint
    // does not know this provider, so it is bypassed, not stacked.
    expect(built.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(built.body.model).toBe("deepseek/deepseek-chat-v3.1");
  });

  it("refuses a custom entry whose base is not a public https URL", () => {
    expect(customModelEntry({
      id: "evil",
      baseUrl: "https://169.254.169.254/latest",
      model: { model: "x", priceIn: 0, priceOut: 0 },
    })).toBeNull();
  });
});
