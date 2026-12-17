/**
 * Worker-only hosting: one Worker serves the app and its API, so the API is on
 * whatever origin the page was loaded from.
 *
 * `cloud.apiUrl` is an absolute URL that a dozen modules read directly, so the
 * token below is resolved once, where the config is read, rather than at each
 * of those call sites. On an instance that hosts the app on Pages nothing
 * changes: `apiUrl` is still an absolute URL, and an empty value still means
 * "no cloud", which is why the token has to be explicit rather than implied by
 * an empty string.
 */

/** The `cloud.apiUrl` value meaning "this Worker serves the app too". */
export const SAME_ORIGIN_API_URL = "same-origin";

/**
 * True when the configured apiUrl asks for the page's own origin.
 *
 * Case- and whitespace-insensitive: the value is written by hand in
 * `osler.config.json`, and `Same-Origin` failing silently would look like a
 * config that does nothing.
 */
export function isSameOriginApiUrl(apiUrl: unknown): boolean {
  return typeof apiUrl === "string" && apiUrl.trim().toLowerCase() === SAME_ORIGIN_API_URL;
}

/**
 * Resolve the same-origin token against the page's origin.
 *
 * Returns the input unchanged when the value is not the token, when there is no
 * window (build time, tests), or when the page has no usable origin (a
 * `file://` document reports "null"). Every one of those cases is a value the
 * caller should keep as it is rather than a reason to guess an origin.
 */
export function resolveSameOriginApiUrl<T extends { cloud: { apiUrl: string } }>(config: T, origin?: string | null): T {
  if (!isSameOriginApiUrl(config.cloud?.apiUrl)) return config;
  const resolved = origin ?? (typeof window !== "undefined" ? window.location?.origin : undefined);
  if (!resolved || resolved === "null") return config;
  // Mutated in place: this runs on the cached config object that render paths
  // compare by identity, and a fresh object per call would invalidate their
  // memoization for no gain.
  config.cloud.apiUrl = resolved;
  return config;
}
