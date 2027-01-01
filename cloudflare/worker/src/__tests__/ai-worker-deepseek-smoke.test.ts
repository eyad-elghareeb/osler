import { describe, expect, it } from "vitest";
import { buildUpstream, isRetryable, targetsFor } from "../../../ai-worker/src/providers.ts";
import { CUSTOM_CACHE_KEY_HEADER, SKIP_CACHE_HEADER, gatewayHeaders } from "../../../ai-worker/src/headers.ts";
import { estimateCostUsd, findModel } from "../../../ai-worker/src/catalog.ts";
import { USAGE_EVENT_NAME, UsageRelay, usageEventFrame, usageFromProvider } from "../ai-usage";
import type { UsageEvent } from "../ai-usage";
import type { ChatRequest } from "../../../ai-worker/src/contract.ts";

// The DeepSeek path, end to end, without a live key.
//
// A recorded DeepSeek SSE transcript is pushed through the same relay the
// worker uses, and the request that would have been sent is built by the same
// builder. What this cannot prove is that DeepSeek accepts the key: that is
// the one thing a live call proves, and scripts/smoke-deepseek.mjs is the
// three lines that do it once a key exists.

const flash = findModel("deepseek/deepseek-flash")!;

/** Wednesday noon UTC: outside DeepSeek's weekday peak windows (01:00-04:00
 *  and 06:00-10:00 UTC), so the assertion below does not depend on the hour
 *  the suite runs at. */
const OFF_PEAK = new Date("2026-12-16T12:00:00Z");

const studentCall: ChatRequest = {
  contract: 1,
  userId: "user-42",
  funding: "student",
  feature: "explain",
  provider: "deepseek",
  model: "deepseek/deepseek-flash",
  body: { messages: [{ role: "user", content: "Explain the JVP in aortic stenosis." }] },
  stream: true,
  gateway: null,
  cache: { enabled: true, ttlSec: 3600 },
  logPayloads: false,
};

// A real DeepSeek stream: three content chunks, a finish chunk, then the usage
// chunk that `stream_options.include_usage` adds. Trimmed to what matters.
const DEEPSEEK_STREAM = [
  'data: {"id":"1","choices":[{"delta":{"role":"assistant","content":""},"index":0}],"usage":null}\n\n',
  'data: {"id":"1","choices":[{"delta":{"content":"A narrow pulse"},"index":0}],"usage":null}\n\n',
  'data: {"id":"1","choices":[{"delta":{"content":" pressure.","index":0},"finish_reason":"stop"}],"usage":null}\n\n',
  'data: {"id":"1","choices":[],"usage":{"prompt_tokens":812,"completion_tokens":64,"total_tokens":876,"prompt_cache_hit_tokens":512,"prompt_cache_miss_tokens":300}}\n\n',
  "data: [DONE]\n\n",
].join("");

describe("DeepSeek smoke: the request that goes out", () => {
  it("targets DeepSeek directly, on the provider's own model name, with a usage-reporting stream", () => {
    const up = buildUpstream(flash, studentCall);
    expect(up.url).toBe("https://api.deepseek.com/chat/completions");
    expect(up.body.model).toBe("deepseek-flash");
    expect(up.body.stream).toBe(true);
    expect(up.body.stream_options).toEqual({ include_usage: true });
    // A caller that leaves max_tokens unset gets the small default, not the
    // model's 384K ceiling.
    expect(up.body.max_tokens).toBe(2_048);
  });

  it("targets the gateway with the provider/model id when a gateway is configured", () => {
    const up = buildUpstream(flash, {
      ...studentCall,
      gateway: { accountId: "acct", id: "osler" },
    });
    expect(up.url).toBe("https://gateway.ai.cloudflare.com/v1/acct/osler/compat/chat/completions");
    expect(up.body.model).toBe("deepseek/deepseek-flash");
  });

  it("never sends a prompt-only cache key, and skips the cache for a student-funded call", () => {
    const headers = gatewayHeaders(studentCall, "sk-student-key", "gw-token", true);
    expect(headers).not.toHaveProperty(CUSTOM_CACHE_KEY_HEADER);
    expect(headers[SKIP_CACHE_HEADER]).toBe("true");
    // Even though this call asked for a 1h cache: their key, their spend.
    expect(headers["cf-aig-cache-ttl"]).toBeUndefined();
  });

  it("carries the provider key as the credential and no gateway headers direct", () => {
    // studentCall has no gateway: destination is the provider directly,
    // so the gateway token must not ride along (viaGateway=false).
    const headers = gatewayHeaders(studentCall, "sk-student-key", "gw-token", false);
    expect(headers.authorization).toBe("Bearer sk-student-key");
    // No cf-aig-* header of any kind reaches a non-gateway host:
    // not the credential, not the log/cache policy, not metadata.
    expect(Object.keys(headers).filter((name) => name.startsWith("cf-aig-"))).toEqual([]);
  });

  it("does not retry a provider answer about the key", () => {
    for (const status of [401, 402, 403, 429]) expect(isRetryable(status)).toBe(false);
    for (const status of [500, 502, 503, 504, 408]) expect(isRetryable(status)).toBe(true);
  });

  it("keeps a student-funded call on one funding source", () => {
    // The main worker builds the target list; this asserts the shape it sends
    // is honoured in order and never grows a target by itself.
    const targets = targetsFor({ ...studentCall, fallback: [{ provider: "openai", model: "openai/gpt-5-mini" }] });
    expect(targets).toEqual([
      { provider: "deepseek", model: "deepseek/deepseek-flash" },
      { provider: "openai", model: "openai/gpt-5-mini" },
    ]);
  });
});

describe("DeepSeek smoke: the stream that comes back", () => {
  it("relays the answer, swallows the usage frame, and reports the tokens DeepSeek counted", () => {
    const usage = usageFromProvider(
      JSON.parse('{"choices":[],"usage":{"prompt_tokens":812,"completion_tokens":64,"prompt_cache_hit_tokens":512}}'),
    );
    expect(usage).toEqual({ input: 812, output: 64, cachedInput: 512 });

    const event: UsageEvent = {
      ...usage,
      provider: "deepseek",
      model: "deepseek/deepseek-flash",
      funding: "student",
      feature: "explain",
      userId: "user-42",
      costUsd: estimateCostUsd(flash, usage, OFF_PEAK),
    };

    const relay = new UsageRelay();
    let forwarded = "";
    // Chunk boundaries land mid-frame in the wild; feed it in 17-byte slices.
    for (let i = 0; i < DEEPSEEK_STREAM.length; i += 17) forwarded += relay.push(DEEPSEEK_STREAM.slice(i, i + 17));
    forwarded += relay.push(usageEventFrame(event));

    expect(forwarded).toContain("A narrow pulse");
    expect(forwarded).toContain("data: [DONE]");
    // The provider's own usage chunk is part of its stream and goes through;
    // only this worker's frame is swallowed.
    expect(forwarded).not.toContain(USAGE_EVENT_NAME);

    expect(relay.end()).toEqual(event);
    // 812 in, 512 of them cached, 64 out at the off-peak flash rate.
    expect(event.costUsd).toBeGreaterThan(0);
    expect(event.costUsd).toBeCloseTo((300 * 0.15 + 512 * 0.003 + 64 * 0.6) / 1_000_000, 12);
  });
});
