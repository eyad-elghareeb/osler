/**
 * MCP OAuth consent rules shared by the consent page and its tests.
 *
 * The worker (cloudflare/worker/src/mcp/oauth.ts) requires the approver
 * to type the redirect host before granting either staff scope to a
 * host that is not this site: `content_admin` reads drafts and answer
 * keys across the instance, so it is not a lesser ask than `admin`.
 * The page must ask for exactly that — when it only asked for `admin`,
 * the default staff consent (content_admin) always failed with a 400
 * the approver had no way to satisfy. `student` scope and a redirect
 * that stays on this site need no typed confirmation.
 */

export type McpGrantScope = "student" | "content_admin" | "admin";

export function needsTypedHostConfirmation(scope: McpGrantScope, ownHost: boolean): boolean {
  return scope !== "student" && !ownHost;
}
