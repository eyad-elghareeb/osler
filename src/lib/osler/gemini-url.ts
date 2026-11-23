import { getConfig } from "./config";

export const GEMINI_DIRECT_BASE = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Base URL for browser-direct Gemini calls. An instance admin may point this
 * at a Cloudflare AI Gateway (BYOK/passthrough) to gain caching, rate limits
 * and request logs; the USER's own key is still sent with every call, so no
 * inference is billed to the instance owner. Empty/omitted = Google direct.
 */
export function geminiApiBase(): string {
  const configured = getConfig()?.defaults?.ai?.gatewayUrl?.trim();
  return configured ? configured.replace(/\/+$/, "") : GEMINI_DIRECT_BASE;
}
