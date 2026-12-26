/**
 * Route-family membership, as a path segment rather than a string prefix.
 *
 * `path.startsWith("/v1/admin")` also matches `/v1/adminXYZ`: the sibling
 * enters the admin handler, spends its rate bucket and scope reads, and
 * answers with the handler's own refusal instead of falling through as the
 * unknown path it is. The inner routes are exact or anchored, so that was
 * never an authorization bypass — but a boundary that is only a label is
 * one loose inner prefix away from becoming one. Every family dispatch
 * asks this instead: the bare family path, or a path under it.
 *
 * NOT a regex `\b`: a hyphen is a non-word character, so `/^\/v1\/admin\b/`
 * would also match `/v1/admin-thing` (the same trap `adminRateBucket`
 * documents for `/v1/mcp`).
 */
export function pathUnder(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}
