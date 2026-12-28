// The contract between the main `osler-cloud` worker and this one.
//
// Two workers, one wire format, versioned on purpose: the main worker sends
// `x-osler-ai-contract` and this worker refuses anything it does not know, so
// a half-deployed pair fails loudly instead of misreading a body it was never
// built for.

export const AI_CONTRACT_VERSION = 1;
export const CONTRACT_HEADER = "x-osler-ai-contract";
export const TOKEN_HEADER = "x-osler-ai-token";

/** Who is paying for this call. It decides which key is used, whether the
 *  response may be cached, and what the main worker is allowed to refuse. */
export type Funding = "student" | "instance";

export interface GatewayConfig {
  accountId: string;
  id: string;
  /** Overridable base, so tests and a cross-account gateway both work. */
  baseUrl?: string;
}

export interface ChatRequest {
  contract: number;
  userId: string;
  funding: Funding;
  feature: string;
  provider: string;
  model: string;
  /** Ordered fallbacks. They never cross a funding source: a student-funded
   *  call that fails stays failed rather than re-billing the instance. */
  fallback?: Array<{ provider: string; model: string }>;
  /** OpenAI-shape body. `stream` and `stream_options` are set by this worker. */
  body: Record<string, unknown>;
  stream: boolean;
  gateway: GatewayConfig | null;
  /** Only instance-funded calls are ever cacheable. */
  cache: { enabled: boolean; ttlSec?: number };
  /** Prompt and answer bodies in the gateway log. Off unless an admin opted in. */
  logPayloads: boolean;
  plan?: "free" | "paid";
  /** Custom OpenAI-compatible providers the targets may name, as the
   *  admin configured them. This worker holds no config, so the rows
   *  ride with the call and are vetted here before a key is sent. */
  customProviders?: Array<{
    id: string;
    baseUrl: string;
    models: Array<{
      model: string;
      label?: string;
      priceIn: number;
      priceOut: number;
      priceCachedIn?: number;
      contextTokens?: number;
      maxOutputTokens?: number;
    }>;
  }>;
}

export interface Usage {
  input: number;
  output: number;
  cachedInput: number;
}

export interface UsageEvent extends Usage {
  provider: string;
  model: string;
  funding: Funding;
  feature: string;
  userId: string;
  /** USD for this call, estimated from the catalog's prices. The main worker
   *  records it so a spend cap does not have to carry its own price table. */
  costUsd: number;
  /** Estimated from the streamed text when the provider never reported
   *  usage: a broken stream was still billed. */
  estimated?: boolean;
}

/** The key material a call actually used. Never crosses back to the caller:
 *  the main worker learns the funding source, not the secret. */
export interface ResolvedKey {
  provider: string;
  key: string;
  source: Funding;
}

export type AiErrorCode =
  | "no_key"
  | "feature_disabled"
  | "provider_unsupported"
  | "provider_error"
  | "provider_timeout"
  | "contract_mismatch"
  | "unauthorized"
  | "bad_request"
  | "not_configured";
