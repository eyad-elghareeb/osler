/**
 * MCP OAuth consent rules shared by the consent page and its tests.
 *
 * The worker (cloudflare/worker/src/mcp/oauth.ts) requires the approver
 * to type the redirect host before granting ANY scope to a host that
 * is not this site: `content_admin` reads drafts and answer keys
 * across the instance, and `student` reads the owner's notes,
 * sessions and progress — neither is a lesser ask than `admin`. The
 * page must ask for exactly that — when it only asked for `admin`,
 * the default staff consent (content_admin) always failed with a 400
 * the approver had no way to satisfy.
 *
 * The host the page shows is derived from the redirect URI itself,
 * never from query params: those are attacker-writable in a direct
 * link to the consent page, and a page that renders "claude.ai,
 * this site" over a redirect to evil.example is the
 * consent-phishing pattern itself. Own-site is the redirect ORIGIN
 * compared with the page's own origin (the consent page lives on the
 * site origin), so a spoofed param cannot dress a foreign callback
 * as ours — or suppress the typed confirmation. Host alone is not
 * enough: a custom app scheme can spell our hostname
 * (`evilapp://app.example/cb`) and the code is delivered to that
 * app's handler, not to this site, so scheme and port count too.
 * The registered
 * client name and the first-time warning likewise never come from
 * params (first_time=0 plus a familiar name was the same spoof);
 * the page fetches them from the worker's authenticated
 * consent-info endpoint and renders no consent until it answers.
 */

export type McpGrantScope = "student" | "content_admin" | "admin";

export function needsTypedHostConfirmation(scope: McpGrantScope, ownHost: boolean): boolean {
  void scope;
  return !ownHost;
}

/** Host of a redirect URI, derived from the URI the code will
 *  actually be delivered to (userinfo never counts: the URL parser
 *  reports the real host). Empty when unparseable/hostless. */
export function consentRedirectHost(redirectUri: string): string {
  try {
    return new URL(redirectUri).host;
  } catch {
    return "";
  }
}

/** True only when the redirect stays on the consent page's own origin:
 *  same scheme, host and port. A custom scheme's origin is opaque
 *  ("null"), so `evilapp://<our host>/cb` is never ours. */
export function consentOwnOrigin(redirectUri: string, pageOrigin: string): boolean {
  try {
    const redirect = new URL(redirectUri);
    return redirect.origin !== "null" && !!pageOrigin && redirect.origin === new URL(pageOrigin).origin;
  } catch {
    return false;
  }
}

/** What the consent page leads with: the host for an http(s) callback,
 *  and scheme + host for anything else, so a custom-scheme callback
 *  that spells our hostname renders as the app it will open
 *  (`evilapp://app.example`), never as our hostname alone. */
export function consentRedirectLabel(redirectUri: string): string {
  try {
    const redirect = new URL(redirectUri);
    if (redirect.protocol === "https:" || redirect.protocol === "http:") return redirect.host;
    return redirect.host ? `${redirect.protocol}//${redirect.host}` : redirect.protocol;
  } catch {
    return "";
  }
}
