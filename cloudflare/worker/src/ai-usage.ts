// Token accounting for a relayed answer.
//
// The AI worker is the only place that sees the provider's `usage` block: for
// a streamed answer it arrives in the last chunk, long after the response
// headers have gone out. So the stream ends with one sentinel event that the
// main worker consumes and does not forward — the count stays exact, the
// ledger stays in the main worker, and the browser never sees the marker.

// Shared with cloudflare/ai-worker, which produces the event this module
// consumes. The types are declared here rather than imported so the module
// stands alone: the AI worker's own contract types are structurally identical,
// and a duplicated type alias is cheaper than a cross-package import cycle.
//
// This file is the ONE implementation of the usage frame and its parser. Both
// ends of the stream use it, so the producer and the consumer cannot drift.

export interface Usage {
  input: number;
  output: number;
  cachedInput: number;
}

export interface UsageEvent extends Usage {
  provider: string;
  model: string;
  funding: "student" | "instance";
  feature: string;
  userId: string;
  /** USD for this call, estimated from the catalog's prices. */
  costUsd: number;
  /** Set when the provider never reported usage and the numbers were
   *  estimated from what was streamed. The call was still billed, so it is
   *  still recorded. */
  estimated?: boolean;
}

export const USAGE_EVENT_NAME = "osler-usage";

export interface ParsedUsage { input: number; output: number; cachedInput: number; costUsd: number }
const MAX_USAGE_TOKENS = 4_000_000;
const MAX_USAGE_USD = 100;
/** Shape-validate a usage frame. Parseable-but-corrupt headers ({}, null,
 *  negative, Infinity via 1e999, string numbers) used to record as zero —
 *  or poison counters — instead of falling back to the priced estimate. */
export function parseUsageEvent(value: unknown): ParsedUsage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const num = (x: unknown, max: number) =>
    typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= max ? x : null;
  const input = num(v.input, MAX_USAGE_TOKENS);
  const output = num(v.output, MAX_USAGE_TOKENS);
  const costUsd = num(v.costUsd, MAX_USAGE_USD);
  const cachedInput = v.cachedInput === undefined ? 0 : num(v.cachedInput, MAX_USAGE_TOKENS);
  if (input === null || output === null || costUsd === null || cachedInput === null) return null;
  if (cachedInput > input) return null;
  if (input + output === 0 && costUsd === 0) return null;
  return { input, output, cachedInput, costUsd };
}
export function parseUsageHeader(header: string | null): ParsedUsage | null {
  if (!header) return null;
  try { return parseUsageEvent(JSON.parse(header)); } catch { return null; }
}

/** The bytes the AI worker appends to a streamed answer. */
export function usageEventFrame(event: UsageEvent): string {
  return `event: ${USAGE_EVENT_NAME}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Map a provider's usage block onto our shape. Providers disagree on names
 *  (OpenAI `prompt_tokens`, Anthropic-style `input_tokens`, DeepSeek's cache
 *  counters), so every field is optional and an absent one is zero rather
 *  than an error: an undercounted call is a quota annoyance, a thrown parse
 *  is a broken answer. */
export function usageFromProvider(payload: unknown): Usage {
  const body = (payload ?? {}) as { usage?: Record<string, unknown>; usageMetadata?: Record<string, unknown> };
  const usage = body.usage ?? {};
  const meta = body.usageMetadata ?? {};
  const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
  const details = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>;
  let input = num(usage.prompt_tokens) || num(usage.input_tokens) || num(meta.promptTokenCount);
  // Gemini's native shape splits output into the visible answer and the
  // thinking that produced it, and bills both: candidates alone undercount
  // every reasoning call. The OpenAI shape's completion_tokens already
  // includes its reasoning subset, so nothing is added there.
  let output =
    num(usage.completion_tokens) ||
    num(usage.output_tokens) ||
    num(meta.candidatesTokenCount) + num(meta.thoughtsTokenCount);
  // A provider that reports one side plus the total has told us the other
  // side; recording it as zero undercounts the ledger and the caps.
  const total = num(usage.total_tokens) || num(meta.totalTokenCount);
  if (total > 0) {
    if (!input && output) input = Math.max(0, total - output);
    if (!output && input) output = Math.max(0, total - input);
  }
  const cachedInput = Math.min(
    input,
    num(details.cached_tokens) || num(usage.prompt_cache_hit_tokens) || num(usage.cached_tokens) || num(meta.cachedContentTokenCount),
  );
  return { input, output, cachedInput };
}

/**
 * Splits a relayed SSE stream into "bytes to forward" and the usage event.
 *
 * Complete lines are processed one at a time and an incomplete trailing line
 * stays buffered, so a chunk boundary in the middle of the sentinel or its
 * JSON can never leak a half-event to the browser.
 */
export class UsageRelay {
  private pending = "";
  private capturing = false;
  private usage: UsageEvent | null = null;

  /** Feed one decoded chunk; returns the text that may be forwarded. */
  push(chunk: string): string {
    this.pending += chunk;
    let out = "";
    let newline = this.pending.indexOf("\n");
    while (newline !== -1) {
      const line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      out += this.consumeLine(line);
      newline = this.pending.indexOf("\n");
    }
    return out;
  }

  /** Flush whatever is left at end of stream; returns the usage if seen. */
  end(): UsageEvent | null {
    if (this.pending) {
      const rest = this.pending;
      this.pending = "";
      // A trailing fragment that is not the sentinel is real content.
      if (!this.capturing) this.consumeLine(rest);
    }
    const usage = this.usage;
    this.usage = null;
    return usage;
  }

  private consumeLine(line: string): string {
    if (line.trim() === `event: ${USAGE_EVENT_NAME}`) {
      this.capturing = true;
      return "";
    }
    if (this.capturing) {
      const data = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (data) {
        try {
          const parsed = JSON.parse(data) as UsageEvent;
          if (parseUsageEvent(parsed)) this.usage = parsed;
        } catch {
          // A malformed usage line costs an undercounted call, nothing else.
        }
      }
      if (line.trim() === "") this.capturing = false;
      return "";
    }
    return `${line}\n`;
  }
}
