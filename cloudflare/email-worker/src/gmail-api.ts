// Gmail API sending over OAuth — the preferred connection method.
//
// Why: the SMTP + App Password path makes this worker impersonate a
// desktop mail client from a Cloudflare egress IP: it must invent an
// EHLO identity, negotiate STARTTLS, and present a long-lived app
// password. Gmail's abuse systems see exactly that shape. The Gmail
// API instead authenticates the *application* with OAuth (scope
// gmail.send — send-only, no read/modify access to the mailbox) and
// Google composes/submits the message itself, the same trust path as
// "Send mail as" from Google's own clients. No EHLO, no BODY=
// declaration, no app password.
//
// Setup (operator, once): Google Cloud project → enable Gmail API →
// OAuth consent screen (External; add the sending account as a test
// user, or publish) → OAuth client (Web application) → obtain a
// refresh token for scope https://www.googleapis.com/auth/gmail.send
// with access_type=offline&prompt=consent → store the three values as
// worker secrets. Full steps in the README. The refresh token is a
// credential: it lives only in secrets, is never logged, and error
// paths below never echo it (or the access token) back to callers.

export interface GmailOAuthEnv {
  GMAIL_USER: string;
  GMAIL_OAUTH_CLIENT_ID?: string;
  GMAIL_OAUTH_CLIENT_SECRET?: string;
  GMAIL_OAUTH_REFRESH_TOKEN?: string;
  /** SMTP fallback credential; only consulted when no OAuth secret
   *  is set at all (see relaySendMode). */
  GMAIL_APP_PASSWORD?: string;
}

/** "oauth" when all three OAuth secrets are present, "partial" when
 *  some but not all are (a misconfiguration that must fail loudly
 *  rather than silently fall back to SMTP), otherwise null. */
export function gmailOAuthState(env: GmailOAuthEnv): "oauth" | "partial" | null {
  const parts = [env.GMAIL_OAUTH_CLIENT_ID, env.GMAIL_OAUTH_CLIENT_SECRET, env.GMAIL_OAUTH_REFRESH_TOKEN]
    .map((v) => (v ?? "").trim().length > 0);
  if (parts.every(Boolean)) return "oauth";
  if (parts.some(Boolean)) return "partial";
  return null;
}

/** How this relay would send right now — the one decision /send,
 *  /batch and /health all read, so they cannot disagree.
 *
 *  "partial" (some OAuth secrets, not all) fails loudly even when an
 *  app password exists: silently falling back to SMTP hides the
 *  misconfiguration the operator meant to fix. "unconfigured" (no
 *  OAuth, no app password) cannot send at all, and naming it up front
 *  matters: /send used to discover it inside the SMTP AUTH attempt,
 *  after the per-recipient/global/day rate budgets were already
 *  spent — three refused reset mails locked the recipient out for
 *  ten minutes after the operator fixed the config. */
export function relaySendMode(
  env: GmailOAuthEnv,
): "oauth" | "smtp" | "partial" | "unconfigured" {
  const oauth = gmailOAuthState(env);
  if (oauth === "oauth") return "oauth";
  if (oauth === "partial") return "partial";
  return (env.GMAIL_APP_PASSWORD ?? "").trim() ? "smtp" : "unconfigured";
}

/** One Google round trip must not hold a send (or a 50-message batch,
 *  one message at a time) open indefinitely: the main worker bounds
 *  its relay call at 10s single / 120s batch, and an unbounded fetch
 *  here outlived both, still spending the day budget it had already
 *  charged. Same bound the SMTP reply reader uses, halved — an HTTPS
 *  API answer is not a mail transaction. */
const GMAIL_API_TIMEOUT_MS = 10_000;

/** RFC 4648 base64url without padding, as Gmail API `raw` requires. */
export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

interface CachedToken {
  accessToken: string;
  /** Epoch ms after which the token must not be reused. */
  expiresAtMs: number;
  /** Fingerprint of the credential set, so a secret rotation in a
   *  warm isolate never reuses a token minted for the old grant. */
  grantKey: string;
}

let cached: CachedToken | null = null;

/** Test seam: drop the in-isolate access-token cache. */
export function resetGmailTokenCache(): void {
  cached = null;
}

function grantKey(env: GmailOAuthEnv): string {
  // Not a secret store — just a change detector. Lengths + suffixes
  // distinguish rotations without keeping whole credentials around.
  const parts = [env.GMAIL_OAUTH_CLIENT_ID ?? "", env.GMAIL_OAUTH_REFRESH_TOKEN ?? ""];
  return parts.map((p) => `${p.length}:${p.slice(-6)}`).join("|");
}

type FetchFn = typeof fetch;

async function accessToken(env: GmailOAuthEnv, fetchFn: FetchFn, nowMs: number): Promise<string> {
  const key = grantKey(env);
  if (cached && cached.grantKey === key && nowMs < cached.expiresAtMs) {
    return cached.accessToken;
  }
  const response = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    // The refresh token rides in this body: never follow a redirect
    // with it, and never wait on Google forever.
    redirect: "manual",
    signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: (env.GMAIL_OAUTH_CLIENT_ID ?? "").trim(),
      client_secret: (env.GMAIL_OAUTH_CLIENT_SECRET ?? "").trim(),
      refresh_token: (env.GMAIL_OAUTH_REFRESH_TOKEN ?? "").trim(),
      grant_type: "refresh_token",
    }),
  });
  const data = (await response.json().catch(() => null)) as
    | { access_token?: unknown; expires_in?: unknown; error?: unknown }
    | null;
  if (!response.ok || typeof data?.access_token !== "string" || !data.access_token) {
    // Google's error code (invalid_grant, invalid_client, …) is safe
    // and actionable; the response body beyond it is not echoed.
    const code = typeof data?.error === "string" ? data.error : `http_${response.status}`;
    throw new Error(`Gmail OAuth token exchange failed (${code})`);
  }
  // Cap the claimed lifetime too: a bogus expires_in must not pin a
  // token in the cache past the hour Google actually grants.
  const ttlSeconds = typeof data.expires_in === "number" && data.expires_in > 60
    ? Math.min(data.expires_in, 3600)
    : 3600;
  cached = {
    accessToken: data.access_token,
    // Refresh a minute early so a send never starts on a dying token.
    expiresAtMs: nowMs + (ttlSeconds - 60) * 1000,
    grantKey: key,
  };
  return cached.accessToken;
}

/**
 * Send one already-built RFC 5322 message via Gmail API
 * users.messages.send. `message` is the exact bytes buildMessage()
 * produced — the same message the SMTP path would DATA — so headers,
 * encodings and content are identical across connection methods.
 */
export async function sendViaGmailApi(
  env: GmailOAuthEnv,
  message: string,
  fetchFn: FetchFn = fetch,
  nowMs: number = Date.now(),
): Promise<void> {
  const token = await accessToken(env, fetchFn, nowMs);
  const raw = base64UrlEncode(new TextEncoder().encode(message));
  const response = await fetchFn("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    // The access token rides in the header: same rule as the exchange.
    redirect: "manual",
    signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ raw }),
  });
  if (response.status === 401) {
    // Token revoked/expired between cache and use: drop it so the
    // caller's retry mints a fresh one instead of failing identically.
    cached = null;
  }
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as
      | { error?: { status?: unknown; message?: unknown } }
      | null;
    const status = typeof data?.error?.status === "string" ? data.error.status : `http_${response.status}`;
    throw new Error(`Gmail API send failed (${status})`);
  }
}
