import { describe, expect, it } from "vitest";
import {
  buildUpstream,
  isRetryable,
  ProviderUnsupported,
  recordTargetOutcome,
  resetTargetHealth,
  retryDelayMs,
  targetCooledDown,
  targetsFor,
} from "../../../ai-worker/src/providers.ts";
import { findModel } from "../../../ai-worker/src/catalog.ts";

const deepseek = findModel("deepseek/deepseek-flash")!;
const workersAi = findModel("workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214")!;

describe("AI worker: direct provider calls", () => {
  it("uses the provider's own endpoint and bare model name", () => {
    const built = buildUpstream(deepseek, { body: { messages: [] }, stream: false, gateway: null });
    expect(built.url).toBe("https://api.deepseek.com/chat/completions");
    expect(built.model).toBe("deepseek-flash");
    expect(built.body.model).toBe("deepseek-flash");
  });

  it("asks a streamed call for the usage block", () => {
    const built = buildUpstream(deepseek, { body: { messages: [] }, stream: true, gateway: null });
    expect(built.body.stream).toBe(true);
    expect(built.body.stream_options).toEqual({ include_usage: true });
  });

  it("clamps an output cap the model cannot honour", () => {
    const built = buildUpstream(deepseek, { body: { max_tokens: 10_000_000 }, stream: false, gateway: null });
    expect(built.body.max_tokens).toBe(8_192);
  });

  it("defaults a missing output cap rather than sending none", () => {
    const built = buildUpstream(deepseek, { body: {}, stream: false, gateway: null });
    expect(built.body.max_tokens).toBe(2_048);
  });
});

describe("AI worker: gateway calls", () => {
  it("uses the compat endpoint and the provider/model id", () => {
    const built = buildUpstream(deepseek, {
      body: { messages: [] },
      stream: true,
      gateway: { accountId: "acct-1", id: "osler" },
    });
    expect(built.url).toBe("https://gateway.ai.cloudflare.com/v1/acct-1/osler/compat/chat/completions");
    expect(built.body.model).toBe("deepseek/deepseek-flash");
  });

  it("honours an overridden gateway base", () => {
    const built = buildUpstream(deepseek, {
      body: {},
      stream: false,
      gateway: { accountId: "a", id: "g", baseUrl: "https://gw.example.com/" },
    });
    expect(built.url).toBe("https://gw.example.com/v1/a/g/compat/chat/completions");
  });
});

describe("AI worker: providers that cannot be called directly", () => {
  it("refuses Workers AI without a gateway instead of reaching for credits", () => {
    expect(() => buildUpstream(workersAi, { body: {}, stream: false, gateway: null })).toThrow(ProviderUnsupported);
  });
});

describe("AI worker: retry policy", () => {
  it("retries transport-shaped failures only", () => {
    expect(isRetryable(500)).toBe(true);
    expect(isRetryable(503)).toBe(true);
    expect(isRetryable(429)).toBe(false);
    expect(isRetryable(401)).toBe(false);
    expect(isRetryable(402)).toBe(false);
    expect(isRetryable(400)).toBe(false);
  });
});

describe("AI worker: targets", () => {
  it("keeps order and drops duplicates", () => {
    const targets = targetsFor({
      provider: "deepseek",
      model: "deepseek/deepseek-flash",
      fallback: [
        { provider: "deepseek", model: "deepseek/deepseek-flash" },
        { provider: "openai", model: "openai/gpt-6-luna" },
      ],
    });
    expect(targets).toEqual([
      { provider: "deepseek", model: "deepseek/deepseek-flash" },
      { provider: "openai", model: "openai/gpt-6-luna" },
    ]);
  });
});

describe("AI worker: retry delay", () => {
  it("honours Retry-After up to the cap", () => {
    expect(retryDelayMs(1, "2")).toBe(2_000);
    expect(retryDelayMs(1, "300")).toBe(5_000);
  });

  it("backs off exponentially with jitter otherwise", () => {
    expect(retryDelayMs(1, null, () => 0)).toBe(150);
    expect(retryDelayMs(2, null, () => 0)).toBe(300);
    expect(retryDelayMs(1, "nonsense", () => 1)).toBe(300);
  });
});

describe("AI worker: target cooldown", () => {
  it("cools a repeatedly failing target down, then probes again", () => {
    resetTargetHealth();
    const t0 = 1_000_000;
    recordTargetOutcome("google", "google/gemini-3.5-flash-lite", false, t0);
    recordTargetOutcome("google", "google/gemini-3.5-flash-lite", false, t0);
    expect(targetCooledDown("google", "google/gemini-3.5-flash-lite", t0)).toBe(false);
    recordTargetOutcome("google", "google/gemini-3.5-flash-lite", false, t0);
    expect(targetCooledDown("google", "google/gemini-3.5-flash-lite", t0 + 1_000)).toBe(true);
    expect(targetCooledDown("google", "google/gemini-3.5-flash-lite", t0 + 61_000)).toBe(false);
    recordTargetOutcome("google", "google/gemini-3.5-flash-lite", true, t0 + 61_000);
    expect(targetCooledDown("google", "google/gemini-3.5-flash-lite", t0 + 61_000)).toBe(false);
    resetTargetHealth();
  });
});
