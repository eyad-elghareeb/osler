// One request shape for every provider.
//
// Everything this worker calls is OpenAI chat-completions shaped: DeepSeek,
// OpenAI and Google AI Studio all publish that endpoint, and Workers AI is
// reached through a gateway's compat endpoint. One builder means adding a
// provider is a catalog row plus a base URL, not a second client.
//
// The one thing that changes with a gateway is the URL and the model id: the
// gateway takes `provider/model` and a Cloudflare token, while a direct call
// takes the provider's own model name and only the provider key.

import type { ChatRequest, GatewayConfig } from "./contract.ts";
import { validGatewayBaseUrl } from "../../worker/src/webhook-url.ts";
import { clampMaxTokens, type ModelEntry } from "./catalog.ts";

export const DEFAULT_GATEWAY_BASE = "https://gateway.ai.cloudflare.com";

const DIRECT_BASES: Record<string, string> = {
  deepseek: "https://api.deepseek.com",
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta/openai",
};

export interface UpstreamRequest {
  url: string;
  /** Model id as the destination expects it. */
  model: string;
  body: Record<string, unknown>;
  /** True only when the destination IS the configured AI Gateway.
   *  The gateway token (cf-aig-authorization) may ride only there:
   *  a custom-provider base or a direct provider endpoint is a third
   *  party host, and presenting the instance's gateway credential to
   *  it hands that host a reusable secret it has no use for. */
  viaGateway: boolean;
}

export class ProviderUnsupported extends Error {
  constructor(provider: string, reason: string) {
    super(`${provider}: ${reason}`);
    this.name = "ProviderUnsupported";
  }
}

function gatewayBase(gateway: GatewayConfig): string {
  const base = (gateway.baseUrl || DEFAULT_GATEWAY_BASE).replace(/\/+$/, "");
  // The payer's provider key and the gateway token ride to this host, so
  // the seam that sends them vets the base itself — the same rule the
  // /decisions seam enforces (r22) and the main worker enforces at config
  // write. A caller that skips the write-side check must not be able to
  // aim those keys at a private address or a userinfo-disguised host.
  if (!validGatewayBaseUrl(base).ok) {
    throw new ProviderUnsupported("gateway", "gateway base must be a public https URL without credentials");
  }
  // accountId/id are single path segments: encoded, a stored value like
  // "../../evil" or "g?x=1" stays a (nonexistent) gateway name instead of
  // traversing to another path on the gateway host with the keys attached.
  return `${base}/v1/${encodeURIComponent(gateway.accountId)}/${encodeURIComponent(gateway.id)}`;
}

/** Build the upstream request. The body is the caller's, with three fields
 *  owned here: `model`, `stream`, and `stream_options.include_usage` (so a
 *  streamed answer still reports its tokens on the last chunk). */
export function buildUpstream(
  entry: ModelEntry,
  req: Pick<ChatRequest, "body" | "stream" | "gateway" | "userId">,
): UpstreamRequest {
  const body: Record<string, unknown> = { ...req.body };
  // DeepSeek isolates its prompt cache by `user_id`. Sending it keeps one
  // student's cached prefix from being served to another, which is what the
  // privacy text promises. It is our opaque user id, not a name or an email.
  if (entry.provider === "deepseek" && req.userId) body.user_id = req.userId;
  body.max_tokens = clampMaxTokens(entry, body.max_tokens ?? body.max_completion_tokens);
  if (body.max_completion_tokens !== undefined) delete body.max_completion_tokens;
  body.stream = req.stream;
  if (req.stream) body.stream_options = { include_usage: true };

  if (entry.customBaseUrl) {
    // The custom base is the destination itself (OpenRouter and kin):
    // stacking the gateway compat endpoint in front of it would name a
    // provider the gateway does not know. The base was vetted when the
    // entry was built (customModelEntry).
    body.model = entry.model;
    return { url: `${entry.customBaseUrl}/chat/completions`, model: entry.model, body, viaGateway: false };
  }

  if (req.gateway) {
    body.model = entry.id;
    return { url: `${gatewayBase(req.gateway)}/compat/chat/completions`, model: entry.id, body, viaGateway: true };
  }

  if (entry.provider === "workers-ai") {
    // Workers AI has no public endpoint that takes a provider key: it needs a
    // Cloudflare account token or Unified Billing, and Unified Billing is the
    // one path a call must never fall through to. Say so instead of trying.
    throw new ProviderUnsupported("workers-ai", "needs an AI Gateway; configure one before selecting this model");
  }
  const base = DIRECT_BASES[entry.provider];
  if (!base) throw new ProviderUnsupported(entry.provider, "no direct endpoint configured");
  body.model = entry.model;
  return { url: `${base}/chat/completions`, model: entry.model, body, viaGateway: false };
}

/** Timeout for one attempt. A model that has not started answering in this
 *  long is not going to answer usefully inside a student's session. */
export const ATTEMPT_TIMEOUT_MS = 90_000;

/** Wall-clock budget for one call across every target and retry. Without it a
 *  primary that hangs plus a fallback that hangs is three minutes of a student
 *  staring at a spinner, and every one of those attempts is billed. */
export const CALL_DEADLINE_MS = 100_000;

/** Retries are for transport failures and 5xx only. A 401/403/402/429 is the
 *  provider answering about this key, and retrying it would be noise at best
 *  and a second bill at worst. */
export function isRetryable(status: number): boolean {
  return status === 408 || status === 425 || status === 500 || status === 502 || status === 503 || status === 504;
}

export const MAX_ATTEMPTS_PER_TARGET = 2;

export interface Target {
  provider: string;
  model: string;
}

/** The ordered list of targets for one call: the primary, then the caller's
 *  fallbacks. It is built by the main worker and never crosses funding
 *  sources, so this function only has to keep the order. */
export function targetsFor(req: Pick<ChatRequest, "provider" | "model" | "fallback">): Target[] {
  const list: Target[] = [{ provider: req.provider, model: req.model }];
  for (const entry of req.fallback ?? []) {
    if (!list.some((t) => t.provider === entry.provider && t.model === entry.model)) list.push(entry);
  }
  return list;
}

/** A rough token count for text, used only when a provider never reported
 *  usage: four characters per token is the usual rule of thumb across these
 *  tokenizers. Overestimating a broken call is the safe direction, because the
 *  provider has already billed for it and the cap has to see it. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/** Delay before retrying one target: exponential with jitter, honouring a
 *  provider's Retry-After up to a cap. Borrowed from Portkey/LiteLLM's retry
 *  policy; the cap is ours, because a provider asking for five minutes is
 *  asking the student to wait five minutes, and the fallback is faster. */
export const RETRY_BASE_MS = 300;
export const RETRY_AFTER_CAP_MS = 5_000;

export function retryDelayMs(attempt: number, retryAfterHeader: string | null, random: () => number = Math.random): number {
  const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.min(RETRY_AFTER_CAP_MS, Math.round(retryAfterSec * 1_000));
  }
  const backoff = RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1);
  return Math.round(backoff * (0.5 + random() / 2));
}

/** Per-target cooldown (circuit breaker, isolate-scoped): a target that
 *  keeps failing is skipped for a while so one sick provider does not tax
 *  every call with its timeout before the fallback runs. In-memory only -
 *  a D1 write per failure is exactly the burn the quotas exist to avoid -
 *  and short, so a recovered provider is retried within the minute. The
 *  first call after the cooldown is the probe: success clears the count. */
export const COOLDOWN_FAILURES = 3;
export const COOLDOWN_MS = 60_000;

interface TargetHealth { failures: number; cooledUntil: number }
const targetHealth = new Map<string, TargetHealth>();

export function targetCooledDown(provider: string, model: string, now: number = Date.now()): boolean {
  const health = targetHealth.get(`${provider}/${model}`);
  return !!health && health.cooledUntil > now;
}

export function recordTargetOutcome(provider: string, model: string, ok: boolean, now: number = Date.now()): void {
  const key = `${provider}/${model}`;
  if (ok) {
    targetHealth.delete(key);
    return;
  }
  const health = targetHealth.get(key) ?? { failures: 0, cooledUntil: 0 };
  health.failures += 1;
  if (health.failures >= COOLDOWN_FAILURES) {
    health.cooledUntil = now + COOLDOWN_MS;
    health.failures = 0;
  }
  if (targetHealth.size > 1_000) targetHealth.clear();
  targetHealth.set(key, health);
}

/** Test seam: cooldown state is isolate state, and a suite must not leak it. */
export function resetTargetHealth(): void {
  targetHealth.clear();
}
