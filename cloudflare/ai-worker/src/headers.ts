// Every header that decides what Cloudflare's AI Gateway does with a call.
//
// Four rules live here, and each one is a test in headers.test.ts:
//
//  1. Funding never blurs. AI Gateway's DEFAULT cache key already hashes the
//     provider, the endpoint, the model, the provider auth header and the full
//     request body. That is exactly the separation we want, so we never send
//     `cf-aig-cache-key`: a prompt-only custom key would let one account's
//     cached answer be served to, and billed as, another's.
//  2. A student-funded call is never cached. Their key, their spend; a shared
//     cache entry defeats the point of them paying for it.
//  3. A call can never fall through to Cloudflare-managed credits. Every
//     request carries `cf-aig-no-wholesale: true`, so a missing or rejected
//     provider key fails instead of quietly billing the instance.
//  4. Payload logging is off unless an admin turned it on. `cf-aig-collect-log-
//     payload: false` keeps the metadata line (model, tokens, cost, status) and
//     stores neither the prompt nor the answer.

import type { ChatRequest } from "./contract.ts";

export const NO_WHOLESALE_HEADER = "cf-aig-no-wholesale";
export const COLLECT_LOG_PAYLOAD_HEADER = "cf-aig-collect-log-payload";
export const METADATA_HEADER = "cf-aig-metadata";
export const SKIP_CACHE_HEADER = "cf-aig-skip-cache";
export const CACHE_TTL_HEADER = "cf-aig-cache-ttl";
/** Named only so a test can assert it is never sent. */
export const CUSTOM_CACHE_KEY_HEADER = "cf-aig-cache-key";

/** Tags every gateway log line without storing a prompt. Three keys keeps us
 *  far inside the gateway's 10-entry / 12,288-byte metadata ceiling. */
export function metadataFor(req: Pick<ChatRequest, "userId" | "feature" | "funding">): string {
  return JSON.stringify({ user_id: req.userId, feature: req.feature, funding: req.funding });
}

/** The gateway headers for one call. `providerKey` is the caller's or the
 *  instance's key and is sent as the provider credential; the gateway never
 *  substitutes one of its own. EVERY `cf-aig-*` header is attached ONLY
 *  when `viaGateway` says the destination is the configured gateway host:
 *  a custom-provider base or a direct provider endpoint is a third-party
 *  host that has no use for the instance's gateway credential, its
 *  log/cache policy, or the user/feature metadata - and a host that
 *  echoes request headers in an error would hand them back to whoever
 *  can read that error. */
export function gatewayHeaders(
  req: ChatRequest,
  providerKey: string,
  gatewayToken?: string,
  viaGateway = false,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${providerKey}`,
  };
  if (!viaGateway) return headers;
  headers[NO_WHOLESALE_HEADER] = "true";
  headers[COLLECT_LOG_PAYLOAD_HEADER] = req.logPayloads ? "true" : "false";
  headers[METADATA_HEADER] = metadataFor(req);
  if (gatewayToken) headers["cf-aig-authorization"] = `Bearer ${gatewayToken}`;
  return { ...headers, ...cacheHeaders(req) };
}

/** Cache is instance-funded only, and only when the feature opted in. A
 *  student-funded call is explicitly skipped rather than merely left
 *  uncached, so a gateway-wide default TTL cannot capture it. */
export function cacheHeaders(req: Pick<ChatRequest, "funding" | "cache">): Record<string, string> {
  if (req.funding === "student") return { [SKIP_CACHE_HEADER]: "true" };
  if (!req.cache.enabled) return {};
  const ttl = req.cache.ttlSec;
  if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) return {};
  return { [CACHE_TTL_HEADER]: String(Math.floor(ttl)) };
}
