import { describe, expect, it } from "vitest";
import { UsageRelay, usageEventFrame, usageFromProvider } from "../../../ai-worker/src/stream.ts";
import type { UsageEvent } from "../../../ai-worker/src/contract.ts";

const event: UsageEvent = {
  input: 900,
  output: 400,
  cachedInput: 0,
  provider: "deepseek",
  model: "deepseek/deepseek-flash",
  funding: "instance",
  feature: "explain",
  userId: "user-1",
};

describe("AI worker: usageFromProvider", () => {
  it("reads the OpenAI shape", () => {
    expect(usageFromProvider({ usage: { prompt_tokens: 900, completion_tokens: 400 } })).toEqual({
      input: 900,
      output: 400,
      cachedInput: 0,
    });
  });

  it("reads DeepSeek's cache counters", () => {
    expect(
      usageFromProvider({ usage: { prompt_tokens: 900, completion_tokens: 400, prompt_cache_hit_tokens: 500 } }),
    ).toEqual({ input: 900, output: 400, cachedInput: 500 });
  });

  it("never reports more cached tokens than input tokens", () => {
    expect(
      usageFromProvider({ usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 900 } }),
    ).toEqual({ input: 100, output: 5, cachedInput: 100 });
  });

  it("is zero, not an error, when a provider sends nothing", () => {
    expect(usageFromProvider({ choices: [] })).toEqual({ input: 0, output: 0, cachedInput: 0 });
    expect(usageFromProvider(null)).toEqual({ input: 0, output: 0, cachedInput: 0 });
  });
});

describe("AI worker: UsageRelay", () => {
  it("forwards the answer and swallows the usage frame", () => {
    const relay = new UsageRelay();
    const forwarded =
      relay.push('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n') + relay.push(usageEventFrame(event));
    expect(forwarded).toContain('"content":"hi"');
    expect(forwarded).not.toContain("osler-usage");
    expect(relay.end()).toEqual(event);
  });

  it("survives a chunk boundary inside the sentinel", () => {
    const relay = new UsageRelay();
    const frame = usageEventFrame(event);
    let forwarded = "";
    // One character at a time: the worst case a real stream can produce.
    for (const char of `data: {"choices":[]}\n\n${frame}`) forwarded += relay.push(char);
    expect(forwarded).toBe('data: {"choices":[]}\n\n');
    expect(relay.end()).toEqual(event);
  });

  it("returns null when the stream carried no usage at all", () => {
    const relay = new UsageRelay();
    relay.push("data: {}\n\n");
    expect(relay.end()).toBeNull();
  });

  it("does not leak a malformed usage line to the browser", () => {
    const relay = new UsageRelay();
    const forwarded = relay.push("event: osler-usage\ndata: {not json}\n\n");
    expect(forwarded).toBe("");
    expect(relay.end()).toBeNull();
  });
});
