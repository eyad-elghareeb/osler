import { swapLocalWithCloud } from "./cloud-swap";
import { scopedPath } from "./scope-path";
import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import { annotationsStore } from "./annotations-store";
import { getConfig, loadConfig } from "@/lib/osler/config";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  fetchTextWithTimeout,
  RequestTimeoutError,
  type TimedTextResponse,
} from "@/lib/osler/fetch-with-timeout";
import {
  storage,
  tracker,
  settings,
  SYNC_KINDS,
  type SyncKind,
  type DataSummary,
  type DataSummaryKind,
  setActiveAccountScope,
} from "@/lib/osler/storage";
import {
  getRealtimeConnId,
  startRealtime,
  stopRealtime,
} from "./cloud/realtime";
import { adoptGuestCredential, ensureGuestCredential, guestCredentialHeaders } from "./guest-credential";

/** Set in sessionStorage when a stored cloud session could not be restored
 *  (revoked / expired beyond the refresh grace). The login screen reads and
 *  clears it to explain why the user was signed out. */
export const SESSION_EXPIRED_FLAG = "osler-cloud-session-expired";
const SYNC_DEBOUNCE_MS = 4_000;
const MIN_SYNC_INTERVAL_MS = 20_000;
/** A first sync of a large library on a slow link legitimately takes longer
 *  than a UI call, so the sync PUTs get their own, longer deadline instead of
 *  being aborted by the default one. They are still bounded: an unbounded
 *  request is the failure mode that leaves the loop waiting with nothing to
 *  retry on. */
const SYNC_PUSH_TIMEOUT_MS = 180_000;
// Foreground (visibility) pulls are a backstop for pokes missed while the
// socket was closed — a tab that flip-flops between apps must not burn a
// reconcile request per switch. Poke pulls and pushes stay instant.
const FOREGROUND_PULL_MIN_MS = 60_000;
// Realtime pokes arrive per pushing device — a burst of N devices pushing at
// once would otherwise trigger N pull cycles. One trailing targeted pull
// covers them all (the poke frame lists exactly which kinds changed).
const POKE_PULL_DEBOUNCE_MS = 1_500;
// Rotate the token through /v1/auth/refresh once it's within this window of
// its expiry, so an active session never dies mid-use.
// Exponential backoff for failed syncs (conflicts, transient 5xx, offline).
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
// Narrow cross-tab rotation race: the loser's 401 can land before the winner
// persists the rotated refresh token — delay once and re-read storage.
const ROTATION_RACE_BACKOFF_MS = 750;
// Storage-quota (413) retry: a permanent limit only clears when the user
// frees space, so a slow pull-biased cycle beats the expo 30s cap.
const QUOTA_RETRY_DELAY_MS = 15 * 60_000;
// Cooldown for kinds structurally refused by a sync push (invalid records
// container): retrying the unchanged payload can never succeed, so refused
// kinds park for this long instead of hammering the worker on backoff.
const QUARANTINE_RETRY_DELAY_MS = 15 * 60_000;
// Only gzip request bodies that actually benefit from it (large sync snapshots).
const GZIP_BODY_THRESHOLD = 4 * 1024;

export interface CloudUser {
  id: string;
  username: string;
  displayName: string;
  role: "student" | "admin" | "content_admin";
  email: string | null;
  hasPassword: boolean;
}

export interface CloudSession {
  token: string;
  expiresAt: number;
  user: CloudUser;
}

/** What sign-in endpoints return: a short-lived session plus an opaque refresh
 *  token. The token stays in localStorage and expires after 30 days without
 *  activity; access bearers are kept only in per-tab sessionStorage. */
export interface AuthResponse extends CloudSession {
  refreshToken?: string;
  refreshExpiresAt?: number;
}


export class CloudApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly retryAfterMs?: number,
    /** Numbers behind a refusal, when the Worker sends them. The storage 413
     *  carries the plan's limit and what is stored, so the panel can say both
     *  instead of repeating one figure that reads like an allowance. */
    public readonly meta?: { limit?: number; planLimit?: number; usedBytes?: number },
  ) {
    super(message);
  }
}

async function cloudConfig() {
  const config = await loadConfig();
  if (!config.cloud.enabled || !config.cloud.apiUrl) return null;
  return config.cloud;
}

/** gzip a JSON request body when it's large enough to be worth it. Falls back
 *  to the raw string when CompressionStream is unavailable or compression
 *  wouldn't shrink the payload. */
async function maybeGzipBody(body: string): Promise<{ body: BodyInit; encoding: string | null }> {
  if (body.length < GZIP_BODY_THRESHOLD || typeof CompressionStream === "undefined") return { body, encoding: null };
  try {
    const bytes = new TextEncoder().encode(body);
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    if (compressed.byteLength >= body.length) return { body, encoding: null };
    return { body: compressed, encoding: "gzip" };
  } catch {
    return { body, encoding: null };
  }
}

async function request<T>(path: string, init: RequestInit & { timeoutMs?: number } = {}, token?: string, extraHeaders?: Record<string, string>): Promise<T> {
  const config = await cloudConfig();
  if (!config) throw new CloudApiError(503, "Cloud accounts are unavailable");
  let body = init.body;
  let encoding: string | null = null;
  if (typeof init.body === "string") {
    const gzipped = await maybeGzipBody(init.body);
    body = gzipped.body;
    encoding = gzipped.encoding;
  }
  // A hung request must become an error the caller can act on. Without this
  // deadline a stalled connection leaves the exam autosave, the submit and
  // every sync pass waiting forever, with no rejection to retry on.
  let timed: TimedTextResponse;
  try {
    timed = await fetchTextWithTimeout(fetch, `${config.apiUrl.replace(/\/$/, "")}${scopedPath(path)}`, {
      ...init,
      body,
      headers: {
        "content-type": "application/json",
        ...(encoding ? { "content-encoding": encoding } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
        ...init.headers,
      },
    });
  } catch (error) {
    if (error instanceof RequestTimeoutError) {
      // 504: the request went out and nothing came back. Callers already treat
      // a 5xx as a retryable, session-level failure, and never as a closed
      // exam attempt (which is 409/410 only).
      throw new CloudApiError(504, "Cloud request timed out", "timeout");
    }
    throw error;
  }
  const { ok, status, headers } = timed;
  // Read the body once, as text: a 2xx whose body cannot be parsed is a
  // FAILURE, never an empty result. `response.json().catch(() => ({}))` used to
  // turn an unreadable payload into "{}", so the sync loop merged nothing and
  // still reported "Synced" — the exact shape of the double-compressed-pull bug.
  const raw = timed.text;
  let bodyJson: (T & { error?: string; code?: string }) | null = null;
  let unreadable = false;
  if (raw) {
    try {
      bodyJson = JSON.parse(raw) as T & { error?: string; code?: string };
    } catch {
      unreadable = true;
    }
  }
  if (!ok) {
    // Honor the server's Retry-After (sync/content 429s carry one): without
    // it every throttled client retries on its own guess and re-hammers the
    // same window. Seconds per spec, clamped to sane bounds.
    let retryAfterMs: number | undefined;
    const retryAfterRaw = headers.get("retry-after");
    if (retryAfterRaw != null) {
      const secs = Number(retryAfterRaw);
      if (Number.isFinite(secs) && secs >= 0) retryAfterMs = Math.min(secs * 1000, 120_000);
    }
    const meta = bodyJson as { limit?: unknown; planLimit?: unknown; usedBytes?: unknown } | null;
    const quota = meta && (typeof meta.planLimit === "number" || typeof meta.usedBytes === "number")
      ? { limit: typeof meta.limit === "number" ? meta.limit : undefined, planLimit: typeof meta.planLimit === "number" ? meta.planLimit : undefined, usedBytes: typeof meta.usedBytes === "number" ? meta.usedBytes : undefined }
      : undefined;
    throw new CloudApiError(status, bodyJson?.error || "Cloud request failed", bodyJson?.code, retryAfterMs, quota);
  }
  if (unreadable) throw new CloudApiError(502, "Cloud sent a response this device could not read", "unreadableResponse");
  return (bodyJson ?? {}) as T;
}

export async function cloudEnabled(): Promise<boolean> {
  return !!await cloudConfig();
}

/**
 * Exam-family request: one silent re-auth retry on 401. An attempt runs while
 * the tab may be backgrounded (throttled timers), so the proactive refresh
 * loop can miss and the stored access token goes stale mid-exam; without the
 * retry every autosave fails silently until submit dies too. restoreCloud-
 * Session is the existing rotation path (session → refresh token, race
 * tolerant); if it cannot re-auth, the original 401 still throws.
 */
async function requestWithAuthRetry<T>(path: string, init: RequestInit = {}): Promise<T> {
  const session = readCloudSession();
  try {
    return await request<T>(path, init, session?.token);
  } catch (error) {
    if (!(error instanceof CloudApiError) || error.status !== 401) throw error;
    const restored = await restoreCloudSession(session);
    if (!restored) throw error;
    return request<T>(path, init, restored.token);
  }
}

export async function cloudGoogleEnabled(): Promise<boolean> {
  const status = await request<{ googleEnabled: boolean }>("/v1/health", { method: "GET" });
  return status.googleEnabled;
}

/** Whether this instance can actually deliver a sign-in code. An older Worker
 *  does not report the field, and a missing field must hide the option rather
 *  than offer a form whose mail can never arrive. */
export async function cloudEmailCodeEnabled(): Promise<boolean> {
  const status = await request<{ emailCodeEnabled?: boolean }>("/v1/health", { method: "GET" });
  return status.emailCodeEnabled === true;
}

// Session persistence lives in ./cloud/session-store and is re-exported here,
// so every existing `from "@/lib/osler/cloud"` import keeps working unchanged.
export {
  REFRESH_AHEAD_MS,
  sessionNeedsRefresh,
  readStoredCloudSession,
  readCloudSession,
  saveCloudSession,
  readRefreshToken,
  clearCloudSession,
  subscribeSessionChanges,
} from "./cloud/session-store";
import {
  DIRTY_KINDS_STORAGE_KEY,
  sessionEpochNow,
  trackRefreshRequest,
  releaseRefreshRequest,
  sessionNeedsRefresh,
  readStoredCloudSession,
  readCloudSession,
  saveCloudSession,
  readRefreshToken,
  clearCloudSession,
} from "./cloud/session-store";

export async function registerCloudAccount(input: {
  username: string;
  email?: string;
  displayName: string;
  password: string;
  turnstileToken?: string;
  /** Required on an invite-only instance; ignored where registration is open. */
  inviteCode?: string;
}): Promise<CloudSession | { ok: boolean; verifySent: boolean }> {
  const res = await request<AuthResponse & { ok?: boolean; verifySent?: boolean }>("/v1/auth/register", { method: "POST", body: JSON.stringify(input) });
  // Email signups get no session until they verify — only persist when the
  // server actually issued one.
  if (!res.token) return { ok: true, verifySent: res.verifySent === true };
  const session = res as AuthResponse;
  saveCloudSession(session);
  // New account has no server settings yet — the first device's local
  // settings will be pushed on the first sync; no pull needed here.
  return session;
}

/** Ask a private instance for an invite. Public and unauthenticated: it writes
 *  a row an admin works through, and it never reveals whether the address is
 *  already known. A 404 means the instance is not taking requests. */
export async function requestInstanceAccess(input: {
  name: string;
  email: string;
  note?: string;
  turnstileToken?: string;
}): Promise<void> {
  await request<{ ok: boolean }>("/v1/access/request", { method: "POST", body: JSON.stringify(input) });
}

export async function cloudUsernameAvailable(username: string): Promise<boolean> {
  const result = await request<{ available: boolean }>(`/v1/auth/username-available?username=${encodeURIComponent(username)}`);
  return result.available === true;
}

/** Verify a Turnstile token for a guest (local-only) login. The guest session
 *  never reaches the auth endpoints, so the bot check runs through this
 *  dedicated pre-auth endpoint instead. */
export async function verifyGuestTurnstile(turnstileToken: string): Promise<boolean> {
  const result = await request<{ ok: boolean; token?: string; expiresAt?: number }>("/v1/guest/verify", {
    method: "POST",
    body: JSON.stringify({ turnstileToken }),
  });
  // The same round trip issues the guest's content credential — content is for
  // students only, and a guest who just passed the bot check should not need a
  // second request (or a second challenge) to read a pack.
  adoptGuestCredential(result.token, result.expiresAt);
  return result.ok === true;
}

export async function loginCloudAccount(input: {
  identifier: string;
  password: string;
  turnstileToken?: string;
  /** `false` on a shared device: the refresh token goes to sessionStorage, so
   *  closing the tab ends the sign-in instead of leaving 30 days behind. */
  keepSignedIn?: boolean;
}): Promise<CloudSession> {
  const { keepSignedIn, ...body } = input;
  const session = await request<AuthResponse>("/v1/auth/login", { method: "POST", body: JSON.stringify(body) });
  saveCloudSession(session, { deviceWide: keepSignedIn !== false });
  // Best-effort: pull the user's saved Gemini API key and account-level
  // settings so they don't have to re-enter them on this device. Settings
  // is account-level and always synced — a device that enabled cloud sync
  // on another machine will pick up `cloud-sync-enabled=true` here.
  void syncGeminiKeyFromCloud();
  void pullSettingsFromCloud(session);
  return session;
}

/**
 * Ask the Worker to mail a one-time sign-in code.
 *
 * The answer is `{ok:true}` whether or not the address has an account — the
 * endpoint must not be usable to find out which addresses are registered — so
 * the caller always shows "check your inbox" and never "no such account".
 */
export async function requestLoginCode(email: string, turnstileToken?: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>("/v1/auth/code/request", { method: "POST", body: JSON.stringify({ email, turnstileToken }) });
}

/**
 * Spend the code and sign in.
 *
 * `keepSignedIn: false` is the shared-device case: the access bearer stays in
 * this tab either way, but the 30-day refresh token goes to sessionStorage
 * instead of localStorage, so closing the tab ends the sign-in and the next
 * student on that iPad gets the sign-in screen.
 */
export async function verifyLoginCode(input: { email: string; code: string; keepSignedIn?: boolean }): Promise<CloudSession> {
  const session = await request<AuthResponse>("/v1/auth/code/verify", { method: "POST", body: JSON.stringify({ email: input.email, code: input.code }) });
  saveCloudSession(session, { deviceWide: input.keepSignedIn !== false });
  void syncGeminiKeyFromCloud();
  void pullSettingsFromCloud(session);
  return session;
}

/** Ask the Worker to mail a code to the address already on the account. That
 *  code is the proof required before the address can be moved, or before an
 *  account with no password can gain one. */
export async function requestAddressCode(session: CloudSession): Promise<{ ok: boolean; retryAfterMs?: number }> {
  return request<{ ok: boolean; retryAfterMs?: number }>("/v1/account/address-code", { method: "POST", body: JSON.stringify({}) }, session.token);
}

export function startGoogleLogin(returnTo?: string, inviteCode?: string): void {
  if (typeof window === "undefined") return;
  const config = getConfig();
  // Same-origin absolute URLs only — the Worker also pins returnTo to
  // ALLOWED_ORIGIN, so a foreign URL could never complete anyway. Lets the
  // admin panel round-trip back after Google sign-in (/login?next=/admin/…).
  let dest = `${window.location.origin}/login`;
  if (returnTo) {
    try {
      const u = new URL(returnTo);
      if (u.origin === window.location.origin) dest = `${u.origin}${u.pathname}${u.search}`;
    } catch {
      /* keep default */
    }
  }
  const returnUrl = dest;
  // Cross-origin hop to the Worker (which 302s to Google) — router.push can't leave the app origin.
  const apiUrl = config.cloud.apiUrl?.replace(/\/$/, "");
  // Guarded: with no configured API URL a location.assign would navigate to a
  // same-origin /v1/... path that doesn't exist (a dead 404 mid-sign-in).
  if (!apiUrl) return;
  // An invite-only instance needs the code to travel with the OAuth state: the
  // start route validates it before any round trip to Google.
  const invite = inviteCode?.trim() ? `&invite=${encodeURIComponent(inviteCode.trim())}` : "";
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination
  window.location.assign(`${apiUrl}/v1/auth/google/start?returnTo=${encodeURIComponent(returnUrl)}${invite}`);
}

export async function consumeGoogleLogin(ticket: string): Promise<CloudSession> {
  const session = await request<AuthResponse>("/v1/auth/google/consume", { method: "POST", body: JSON.stringify({ ticket }) });
  saveCloudSession(session);
  void syncGeminiKeyFromCloud();
  void pullSettingsFromCloud(session);
  return session;
}

/**
 * Rotate the current session through the Worker's /v1/auth/refresh endpoint.
 * The Worker accepts a still-signed token even after its `exp` claim passes
 * (within a 48-hour grace) and returns a brand-new session; the old one is
 * revoked server-side.
 *
 * Prefer `restoreCloudSession()` (short-lived rotation, then the year-long
 * refresh token) over calling this directly — it alone cannot re-auth a
 * device whose session lapsed beyond the grace window.
 *
 * Returns null on any failure (revoked session, network error, cloud
 * disabled). The refreshed session is persisted via `saveCloudSession` and
 * broadcast to other tabs / the session provider via
 * `osler-cloud-session-refreshed`.
 */
function persistRotatedSession(next: CloudSession | AuthResponse, epoch: number): CloudSession | null {
  if (!next?.token || typeof next.expiresAt !== "number" || !next?.user) return null;
  // The session changed while this rotation was in flight - a sign-out, or a
  // different account signing in. Writing now would restore a session the user
  // ended, and the bearer would be one the server has just been asked to
  // revoke. Drop it: the rotation is for an identity that no longer exists.
  if (epoch !== sessionEpochNow()) return null;
  saveCloudSession(next, { silent: true });
  const pure: CloudSession = { token: next.token, expiresAt: next.expiresAt, user: next.user };
  try {
    window.dispatchEvent(new CustomEvent("osler-cloud-session-refreshed", { detail: { session: pure } }));
  } catch {
    // ignore
  }
  return pure;
}

/** Throwing core of the access-token rotation (see `refreshCloudSession`). */
async function rotateSessionOrThrow(session: CloudSession): Promise<CloudSession | null> {
  const epoch = sessionEpochNow();
  const controller = new AbortController();
  trackRefreshRequest(controller);
  try {
    const next = await request<AuthResponse>(
      "/v1/auth/refresh",
      // A caller-supplied signal replaces the request's own deadline, so the
      // deadline travels with it: cancelling on sign-out must not also mean
      // "wait forever if the network hangs".
      { method: "POST", body: "{}", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)]) },
      session.token,
    );
    return persistRotatedSession(next, epoch);
  } finally {
    releaseRefreshRequest(controller);
  }
}

export async function refreshCloudSession(session: CloudSession): Promise<CloudSession | null> {
  try {
    return await rotateSessionOrThrow(session);
  } catch {
    return null;
  }
}

/**
 * Throwing core of the refresh-token rotation (see `refreshViaToken`).
 * Rotation-race tolerant: refresh tokens are single-use server-side, so when
 * two tabs spend the same token at once the loser gets a 401 even though a
 * valid rotated token now sits in shared localStorage (written by the
 * winner). On a 401 it re-reads storage once — and once more after a short
 * backstop delay for the narrow "loser's 401 beat the winner's persist"
 * window — instead of wrongly declaring the device dead.
 */
async function rotateViaRefreshTokenOrThrow(refreshToken: string, retried = false): Promise<CloudSession | null> {
  // The refresh-token path is the device's re-auth route and it is reached at
  // boot and on 401s, so it is the likeliest thing to be in flight when a
  // sign-out happens. Same two guards as the access-token rotation.
  const epoch = sessionEpochNow();
  const controller = new AbortController();
  trackRefreshRequest(controller);
  try {
    const next = await request<AuthResponse>(
      "/v1/auth/refresh-token",
      { method: "POST", body: JSON.stringify({ refreshToken }), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)]) },
    );
    return persistRotatedSession(next, epoch);
  } catch (error) {
    if (!retried && error instanceof CloudApiError && error.status === 401) {
      const current = readRefreshToken();
      if (current && current !== refreshToken) return rotateViaRefreshTokenOrThrow(current, true);
      // Same stored token: the winning tab's 401 came back before it
      // persisted the rotation. One bounded delay-and-re-read backstop
      // covers that race instead of declaring this device dead while a
      // sibling tab is perfectly signed in.
      await new Promise((resolve) => setTimeout(resolve, ROTATION_RACE_BACKOFF_MS));
      const latest = readRefreshToken();
      if (latest && latest !== refreshToken) return rotateViaRefreshTokenOrThrow(latest, true);
    }
    throw error;
  } finally {
    releaseRefreshRequest(controller);
  }
}

/**
 * Spend the device's long-lived refresh token for a fresh session +
 * refresh-token pair (single-use rotation server-side). Returns null on any
 * failure — revoked, expired, or simply offline. Never throws.
 */
export async function refreshViaToken(): Promise<CloudSession | null> {
  const token = readRefreshToken();
  if (!token) return null;
  try {
    return await rotateViaRefreshTokenOrThrow(token);
  } catch {
    return null;
  }
}

/**
 * Best-effort silent re-authentication: try the short-lived session rotation
 * first, then the long-lived refresh token. Used at boot, by the proactive
 * loop, and on sync 401s — this is what keeps users signed in for months
 * without a password prompt. Returns null only when both paths fail (or
 * there is nothing to rotate with); callers must decide whether the failure
 * is authoritative (revoked) or transient (offline) before signing anyone out.
 */
export async function restoreCloudSession(stored: CloudSession | null): Promise<CloudSession | null> {
  if (stored) {
    const viaSession = await refreshCloudSession(stored);
    if (viaSession) return viaSession;
  }
  return refreshViaToken();
}

/** True when the server explicitly rejected the credential (unknown, revoked,
 *  expired past every grace) — as opposed to a network error, where the
 *  credential may still be perfectly valid and must NOT be discarded. */
export function isAuthoritativeAuthFailure(error: unknown): boolean {
  return error instanceof CloudApiError && (error.status === 401 || error.status === 403 || error.status === 404);
}

/**
 * Provenance marker: set when the local Gemini key copy was pulled from the
 * cloud account. Lets a later sync safely remove a stale local copy when the
 * key is deleted on another device — without touching locally-entered keys.
 */
export const GEMINI_CLOUD_SYNCED_FLAG = "osler_gemini_cloud_synced";

const GEMINI_API_KEY = "osler_gemini_api_key";
const GEMINI_MODEL = "osler_gemini_model";
const GEMINI_MAX_WAIT = "osler_gemini_max_wait";

/** Write a cloud-pulled Gemini key into localStorage and flag it as
 *  cloud-synced so a future removal can be reconciled across devices. */
export function applyGeminiKeyInfo(info: {
  apiKey: string | null;
  model?: string | null;
  maxWait?: number | null;
}): void {
  if (typeof window === "undefined") return;
  if (!info.apiKey) return;
  writeLocal(GEMINI_API_KEY, info.apiKey);
  if (info.model) writeLocal(GEMINI_MODEL, info.model);
  if (info.maxWait != null) writeLocal(GEMINI_MAX_WAIT, String(info.maxWait));
  writeLocal(GEMINI_CLOUD_SYNCED_FLAG, "1");
  window.dispatchEvent(new CustomEvent("osler-gemini-key-synced", { detail: info }));
}

/** Remove the locally-cached Gemini key copy entirely. */
export function clearGeminiLocalKey(): void {
  if (typeof window === "undefined") return;
  removeLocal(GEMINI_API_KEY);
  removeLocal(GEMINI_MODEL);
  removeLocal(GEMINI_MAX_WAIT);
  removeLocal(GEMINI_CLOUD_SYNCED_FLAG);
}

/**
 * Fetch the user's saved Gemini API key from /v1/account/gemini-key and write
 * it to localStorage so the AI assistant / qbank-studio / osce-studio pick
 * it up. Silently no-ops if cloud isn't enabled, the session is missing, or
 * the user has never saved a key.
 *
 * Reconciliation: when the cloud reports the key was removed, the local copy
 * is deleted too — but only if it came from a previous cloud sync, so a
 * locally-entered key is never wiped.
 */
export async function syncGeminiKeyFromCloud(): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    const session = readCloudSession();
    if (!session?.token) return;
    const apiUrl = resolvedApiUrl();
    if (!apiUrl) return;
    const res = await fetch(`${apiUrl}/v1/account/gemini-key`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    if (!res.ok) return;
    const info = await res.json();
    if (info?.hasKey && info.apiKey) {
      applyGeminiKeyInfo(info);
    } else if (info?.hasKey === false) {
      // Key removed on another device — drop the stale local copy only if it
      // was cloud-synced before. Never a locally-entered key.
      if (readLocal(GEMINI_CLOUD_SYNCED_FLAG) === "1") {
        clearGeminiLocalKey();
      }
    }
  } catch {
    // silent
  }
}

/**
 * Pull the account-level settings snapshot (always synced) so a new device
 * inherits the account's preferences — notably `cloud-sync-enabled` — on its
 * first login. Best-effort: no-ops when offline or when the settings doc
 * hasn't been created yet (e.g. first-ever login on the account).
 */
export async function pullSettingsFromCloud(sessionOverride?: CloudSession): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    const session = sessionOverride ?? readCloudSession();
    if (!session?.token) return;
    const apiUrl = resolvedApiUrl();
    if (!apiUrl) return;
    await storage.ensureCacheHydrated();
    const remote = await request<Record<string, { records: Record<string, unknown>; updatedAt: number }>>(
      `/v1/sync?kinds=settings`,
      {},
      session.token,
    );
    if (remote.settings) {
      await storage.mergeCloudSnapshot(remote);
      // Keep the in-memory pref in sync so the realtime hub and the
      // session provider see the new value without an extra IDB read. An
      // absent legacy preference inherits the enabled-by-default policy.
      try {
        syncEnabledPref = (await settings.get(CLOUD_SYNC_PREF)) !== "false";
      } catch {}
    }
  } catch {
    // silent – settings sync is best-effort on login/restore
  }
}

/** The cloud's per-kind record counts + max updatedAt — fetched cheaply via
 *  GET /v1/sync?head=true (the worker's HEAD-style summary endpoint). Used
 *  by the conflict-detection logic so the UI can decide whether to prompt
 *  the user before merging local data into a fresh account. Returns `null`
 *  when the fetch fails (offline / 5xx) — the caller must distinguish
 *  "remote is empty" (safe to proceed) from "remote is unknown" (defer the
 *  decision so a real conflict isn't silently swallowed). */
export async function fetchRemoteDataSummary(session: CloudSession): Promise<DataSummary | null> {
  try {
    const head = await request<{
      timestamps?: Record<string, number>;
      counts?: Record<string, number>;
    }>("/v1/sync?head=true", {}, session.token);
    const ts = head.timestamps ?? {};
    const counts = head.counts ?? {};
    const pick = (kind: SyncKind): DataSummaryKind => ({
      count: typeof counts[kind] === "number" ? counts[kind] : 0,
      latestTimestamp: typeof ts[kind] === "number" ? ts[kind] : 0,
    });
    return {
      qbank: pick("qbank"),
      flashcards: pick("flashcards"),
      sessions: pick("sessions"),
      notes: pick("notes"),
      articleHighlights: pick("articleHighlights"),
      achievements: pick("achievements"),
      annotations: pick("annotations"),
      bookmarks: pick("bookmarks"),
      tracker: pick("tracker"),
      settings: pick("settings"),
    };
  } catch {
    return null;
  }
}

/**
 * "Keep this device's data" — push every local store to the cloud WITHOUT
 * pulling, so the device's data wins and the cloud ends up with the local
 * records as its latest state. The caller should already have called
 * `fetchRemoteDataSummary` (and shown the prompt) before this fires.
 *
 * Per-kind optimistic concurrency headers keep the push idempotent against
 * any silent edits on other devices that landed while this one was offline.
 * Instance-level config flags (syncQbank / syncFlashcards / syncContent)
 * are honoured so disabled kinds stay disabled on this device.
 */
export async function pushAllToCloud(session: CloudSession): Promise<void> {
  await storage.ensureCacheHydrated();
  // Read the cloud's authoritative per-kind timestamps so each push is
  // optimistic-concurrency checked against what the server actually has.
  let serverTimestamps: Record<string, number> = {};
  try {
    const head = await request<{ timestamps?: Record<string, number> }>("/v1/sync?head=true", {}, session.token);
    serverTimestamps = head.timestamps ?? {};
  } catch {
    // Offline — push without OCC headers and let the next reconcile re-pull.
  }
  const activeKinds = SYNC_KINDS.filter(pullableKind);
  const headers: Record<string, string> = { "x-osler-realtime-conn": getRealtimeConnId() };
  for (const kind of activeKinds) {
    if (serverTimestamps[kind] > 0) headers[`x-sync-since-${kind}`] = String(serverTimestamps[kind]);
  }
  const payload = storage.exportSyncSnapshot(activeKinds);
  await request("/v1/sync", {
    method: "PUT",
    headers,
    body: JSON.stringify(payload),
    timeoutMs: SYNC_PUSH_TIMEOUT_MS,
  }, session.token);
}

/**
 * "Keep cloud's data" — fetch every kind from the cloud FIRST, then wipe
 * local (preserving the live session mirror) and merge the snapshot in.
 * Pull-then-wipe means a network failure leaves the user with their
 * original local data intact — wiping first would have been destructive
 * on transient network errors.
 */
export async function pullAllFromCloud(session: CloudSession): Promise<void> {
  // Pull first so a network failure doesn't destroy local state.
  const remote = await request<Record<string, { records: Record<string, unknown>; updatedAt: number }>>(
    `/v1/sync?kinds=${SYNC_KINDS.join(",")}`,
    {},
    session.token,
  );
  // Wipe local (session preserved) and merge the snapshot in, as one unit:
  // if the wipe or merge fails part-way (quota, bad record) the original
  // local data is restored and a CloudSwapError is thrown for the dialog.
  await storage.ensureCacheHydrated();
  // The backup covers everything the wipe removes (all of IndexedDB, active
  // session included, plus the osler-* localStorage keys), so a failed swap
  // really does put this device back exactly as it was.
  await swapLocalWithCloud(remote, {
    capture: () => storage.snapshotLocal(),
    wipe: () => storage.wipeAllKeepSession(),
    merge: (snap) => storage.mergeCloudSnapshot(snap as Parameters<typeof storage.mergeCloudSnapshot>[0]),
    restore: (backup) => storage.restoreLocal(backup),
  });
}

/**
 * "Merge" — do the same pull-then-push that the normal sync loop performs,
 * but synchronously so the dialog can wait for it before dismissing. Used
 * by the conflict-resolution flow when the user picks "merge" without
 * having enabled cloud sync on this device.
 */
export async function mergeNow(session: CloudSession): Promise<void> {
  await storage.ensureCacheHydrated();
  // 1. Pull: HEAD first so we know which kinds are stale server-side.
  let serverTimestamps: Record<string, number> = {};
  try {
    const head = await request<{
      timestamps?: Record<string, number>;
      quota?: { usedBytes: number; limitBytes: number };
    }>("/v1/sync?head=true", {}, session.token);
    serverTimestamps = head.timestamps ?? {};
  } catch {
    // Offline — push without OCC; the next reconcile will re-pull.
  }
  // 2. Pull every kind the server actually has. Filter through pullableKind
  // so config-disabled kinds stay disabled on this device.
  const pullable = SYNC_KINDS.filter(pullableKind);
  if (pullable.length > 0) {
    try {
      const remote = await request<Record<string, { records: Record<string, unknown>; updatedAt: number }>>(
        `/v1/sync?kinds=${pullable.join(",")}`,
        {},
        session.token,
      );
      await storage.mergeCloudSnapshot(remote);
      for (const kind of SYNC_KINDS) {
        if (remote[kind]) serverTimestamps[kind] = remote[kind].updatedAt ?? 0;
      }
    } catch {
      // Offline — push without a prior pull. The OCC headers will be missing
      // and the server uses last-writer-wins; this is the same behaviour the
      // regular sync loop has when it pushes without a prior pull.
    }
  }
  // 3. Push local with optimistic-concurrency headers.
  const headers: Record<string, string> = { "x-osler-realtime-conn": getRealtimeConnId() };
  for (const kind of SYNC_KINDS) {
    if (serverTimestamps[kind] > 0) headers[`x-sync-since-${kind}`] = String(serverTimestamps[kind]);
  }
  // Annotations are read from an in-memory copy; make sure it is warm before
  // exporting, or a device that never opened the dock would push an empty kind.
  await annotationsStore.ready();
  const payload = storage.exportSyncSnapshot(SYNC_KINDS.filter(pullableKind));
  await request("/v1/sync", {
    method: "PUT",
    headers,
    body: JSON.stringify(payload),
    timeoutMs: SYNC_PUSH_TIMEOUT_MS,
  }, session.token);
}

/** Per-kind gate used by both the background sync loop AND the one-shot
 *  conflict-resolution push/pull/merge. Defaults to `true` when the config
 *  hasn't loaded yet — the cloud worker enforces the same gate server-side,
 *  so the worst case is a one-shot push that lands on a kind the instance
 *  has disabled; the server drops it and the next reconcile cleans up. */
function pullableKind(kind: SyncKind): boolean {
  if (kind === "settings") return true;
  const cfg = (() => {
    try { return getConfig().cloud as { syncQbank?: boolean; syncFlashcards?: boolean; syncContent?: boolean }; } catch { return {} as { syncQbank?: boolean; syncFlashcards?: boolean; syncContent?: boolean }; }
  })();
  if (kind === "qbank") return cfg.syncQbank !== false;
  if (kind === "flashcards") return cfg.syncFlashcards !== false;
  // Tracker is study-progress data (not content sessions/notes) but the
  // content gate is the closest match — progress-type syncs all follow it.
  if (kind === "tracker") return cfg.syncContent !== false;
  return cfg.syncContent !== false;
}

/** Helper: resolve the cloud API URL the same way admin-api.ts does. */
// Exported for the Gemini transport: the proxy lives on the same API base.
export function resolvedApiUrl(): string | null {
  if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_CLOUD_API_URL) {
    return process.env.NEXT_PUBLIC_CLOUD_API_URL.replace(/\/$/, "");
  }
  try {
    const cfg = getConfig().cloud;
    if (cfg.enabled && cfg.apiUrl) return cfg.apiUrl.replace(/\/$/, "");
  } catch {}
  return null;
}

/**
 * Resolve the cloud API URL synchronously (no config reload). Used by the
 * admin R2 browser / image-upload helpers to fetch R2-backed content
 * directly from the Worker — replacing the old /api/r2-fetch proxy that
 * lived in the Pages backend. Returns null if cloud is disabled.
 */
export function resolvedCloudApiUrlSync(): string | null {
  return resolvedApiUrl();
}

export interface CloudAccount {
  user: CloudUser;
  providers: string[];
}

export async function getCloudAccount(session: CloudSession): Promise<CloudAccount> {
  return request<CloudAccount>("/v1/auth/me", { method: "GET" }, session.token);
}

export interface AccountUpdateResult extends CloudAccount {
  /** Present only when an address change was refused: the rest of the edit was
   *  saved, the address was not, and this says why. The account in the same
   *  body already shows the old address, so nothing has to be inferred. */
  addressChange?: { error: string; code?: string };
}

export async function updateCloudAccount(session: CloudSession, input: { displayName: string; email: string | null; currentPassword?: string; addressCode?: string }): Promise<AccountUpdateResult> {
  // `currentPassword` is only sent when the address changes on an account that
  // has a password: the Worker answers 401 without it, and an account without
  // one (Google/OTP sign-in) must not be asked for it at all.
  return request<AccountUpdateResult>("/v1/account", { method: "PATCH", body: JSON.stringify(input) }, session.token);
}

export async function changeCloudPassword(session: CloudSession, input: { currentPassword?: string; password: string; addressCode?: string }): Promise<CloudSession> {
  // Present this device's refresh token so the server keeps it while killing
  // every other device's silent re-auth path; the response carries a fresh
  // pair that saveCloudSession persists (session + rotated refresh token).
  const next = await request<AuthResponse>("/v1/account/password", { method: "POST", body: JSON.stringify({ ...input, refreshToken: readRefreshToken() }) }, session.token);
  saveCloudSession(next);
  return next;
}

export async function exportCloudAccount(session: CloudSession): Promise<unknown> {
  return request("/v1/account/export", { method: "GET" }, session.token);
}

/* ── Session / device management ─────────────────────────────────────────── */

/** One active sign-in ("device") for the account. */
export interface CloudSessionInfo {
  id: string;
  /** Raw User-Agent string captured at sign-in (null for legacy rows). */
  userAgent: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  /** True when this is the session making the request. */
  current: boolean;
}

/** List every active session for the account (newest activity first). */
export async function listCloudSessions(session: CloudSession): Promise<CloudSessionInfo[]> {
  const result = await request<{ sessions: CloudSessionInfo[] }>("/v1/account/sessions", { method: "GET" }, session.token);
  return result.sessions ?? [];
}

/** Revoke one session ("sign out that device"). */
export async function revokeCloudSession(session: CloudSession, sessionId: string): Promise<void> {
  await request(`/v1/account/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }, session.token);
}

/** Revoke every session except the caller's (sign out all other devices —
 *  their refresh tokens die too, so they land on the login screen). */
export async function revokeOtherCloudSessions(session: CloudSession): Promise<void> {
  await request("/v1/account/sessions/revoke-others", { method: "POST", body: JSON.stringify({ refreshToken: readRefreshToken() }) }, session.token);
}

export async function deleteCloudAccount(session: CloudSession, input: { password?: string }): Promise<void> {
  await request("/v1/account", { method: "DELETE", body: JSON.stringify({ confirm: "DELETE", ...input }) }, session.token);
  clearCloudSession();
}

export async function requestAccountPasswordReset(session: CloudSession): Promise<void> {
  await request("/v1/account/reset/request", { method: "POST", body: "{}" }, session.token);
}

export async function requestPasswordReset(email: string, turnstileToken?: string): Promise<void> {
  await request("/v1/auth/reset/request", { method: "POST", body: JSON.stringify({ email, turnstileToken }) });
}

export async function confirmPasswordReset(token: string, password: string, turnstileToken?: string): Promise<void> {
  await request("/v1/auth/reset/confirm", { method: "POST", body: JSON.stringify({ token, password, turnstileToken }) });
}

export async function requestEmailVerify(email: string, turnstileToken?: string): Promise<{ verifySent: boolean }> {
  return request<{ verifySent: boolean }>("/v1/auth/verify/request", { method: "POST", body: JSON.stringify({ email, turnstileToken }) });
}

export async function confirmEmailVerify(token: string): Promise<{ ok: boolean; verified: boolean }> {
  return request<{ ok: boolean; verified: boolean }>("/v1/auth/verify/confirm", { method: "POST", body: JSON.stringify({ token }) });
}

export async function logoutCloudAccount(session: CloudSession | null): Promise<void> {
  // The local session goes FIRST, synchronously, and the server call follows.
  //
  // The caller does not await this: `logout()` in session-context clears the
  // React state and pushes /login straight away, so anything this function
  // does after its first await lands on a page the user is already looking at.
  // With the clear in a `finally` after the request, the bearer stayed in
  // sessionStorage for the whole round trip — a reload or a second tab in that
  // window restored a signed-in session the user had just ended, and an offline
  // logout left it there until the tab closed.
  //
  // The refresh token is read before the clear because the clear removes it,
  // and it still travels to the server so a sibling tab cannot re-authenticate
  // behind an explicit logout. A failed revoke is not a reason to keep the
  // local session: the user asked to be signed out.
  const refreshToken = readRefreshToken();
  clearCloudSession();
  if (!session) return;
  try {
    await request("/v1/auth/logout", { method: "POST", body: JSON.stringify({ refreshToken }) }, session.token);
  } catch {
    // Revoking is best effort; the session is already gone locally.
  }
}

/* ── QBank choice stats ──
 * Aggregated peer-answer percentages (see question-stats.ts for the client
 * buffer/cache). Auth is optional — guests contribute and read too; the
 * worker stores only anonymous aggregate counts.
 */

export interface QuestionChoiceStats {
  /** Choice counts, indexed by choice position. */
  c: number[];
  /** Total respondents across all choices. */
  t: number;
  /** Option count recorded when the counter was written — lets the client
   *  detect aggregates that went stale after the pack was edited. */
  oc: number;
  /** Whole percentages precomputed by the worker's 12h cron. When absent
   *  (older worker), clients derive the same value from c/t. */
  p?: number[];
}

interface QuestionStatsResponse {
  stats: Record<string, QuestionChoiceStats>;
  percentages?: Record<string, number[]>;
  computedAt?: number;
  source?: "cron" | "live";
}

/** Report answered choices for a finished session. `answers` entries are
 *  [questionId, chosenIndex, optionsCount]. Every answered MCQ is reported;
 *  the worker dedupes per contributor (signed-in account hash or guest
 *  UUID), so retakes/repeats never inflate aggregates. Throws on failure. */
export async function reportQuestionStats(uid: string, aid: string, answers: Array<[string, number, number]>): Promise<void> {
  const session = readCloudSession();
  if (!session) {
    // Guests contribute through the credential the worker issued, so a client
    // can no longer rotate a made-up id to stuff a question's distribution.
    if (!guestCredentialHeaders()["x-osler-guest"]) await ensureGuestCredential();
    await request("/v1/qbank/stats", { method: "POST", body: JSON.stringify({ uid, aid, answers }), headers: guestCredentialHeaders() });
    return;
  }
  await request("/v1/qbank/stats", { method: "POST", body: JSON.stringify({ uid, aid, answers }) }, session.token);
}

/** Fetch aggregated choice stats for every question in a pack. Throws on failure.
 *
 * The worker gates this read exactly like the pack itself (a session or a guest
 * credential), because the distributions are content-derived. A guest therefore
 * has to present the credential it already holds for every other content fetch;
 * mint one first if this device has none yet, or the call comes back 401 and
 * review mode loses its peer percentages for no visible reason. */
export async function fetchQuestionStats(uid: string): Promise<Record<string, QuestionChoiceStats>> {
  const session = readCloudSession();
  if (!session && !guestCredentialHeaders()["x-osler-guest"]) await ensureGuestCredential();
  const result = await request<QuestionStatsResponse>(
    `/v1/qbank/stats?uid=${encodeURIComponent(uid)}`,
    session ? { method: "GET" } : { method: "GET", headers: guestCredentialHeaders() },
    session?.token,
  );
  // Fold the precomputed percentages into each stat so every consumer gets
  // them without a second fetch or a second shape to handle.
  for (const [qid, stat] of Object.entries(result.stats)) {
    if (!stat.p && result.percentages?.[qid]) stat.p = result.percentages[qid];
  }
  return result.stats;
}

/* ── Exam mode ──
 * Proctored, server-graded exams (see cloudflare/worker/src/exams.ts).
 * The answer key never reaches this device: `start` returns sanitized
 * items (no `correct`, no `explanation`, no `modelAnswer`/`rubric`, no
 * tags) and a short-lived asset ticket for pack images. Exams mix MCQ,
 * EMQ stems, passage-backed questions and written prompts — each rendered
 * with the same interface patterns as the QBank QuizView. Scores are only
 * disclosed after the admin releases them (or immediately, when the exam's
 * release policy says so); written answers are graded manually by an
 * admin, so a released score can still be provisional (gradingPending).
 */

export type ExamItemType = "mcq" | "emq" | "passage" | "written";

/** One answer value: a choice index for MCQ/EMQ/passage items, free text
 *  for written items. */
export type ExamAnswerValue = number | string;

export interface ExamSummary {
  id: string;
  title: string;
  status: "active" | "closed" | "converted";
  language: string;
  durationMinutes: number;
  attemptsPolicy: "single" | "multiple";
  maxAttempts: number | null;
  availableFrom: number | null;
  availableUntil: number | null;
  releasePolicy: "immediate" | "manual";
  /** Scheduled release instant (manual policy only) — set until it fires. */
  releaseAt: number | null;
  showAnswers: "full" | "score_only";
  passingPercent: number | null;
  shuffleQuestions: boolean;
  /** Shuffle the answer options within each question, per attempt. */
  shuffleChoices: boolean;
  questionCount: number;
  releasedAt: number | null;
  released: boolean;
  createdAt: number;
  /** Browsable organization (0002): unfiled exams carry null. */
  folderId: string | null;
  /** Resolved server-side so lists never re-join folders client-side. */
  folderName: string | null;
  myAttempts: number;
  myActiveAttempt: { id: string; deadlineAt: number; startedAt: number; attemptNumber: number } | null;
  myBestResult: { attemptId: string; scorePercent: number; correctCount: number; totalQuestions: number; submittedAt: number; passingPercent: number | null; gradingStatus?: ExamGradingStatus } | null;
}

/** One browsable exam folder (nested tree, 0002). */
export interface ExamFolderInfo {
  id: string;
  parentId: string | null;
  name: string;
  position: number;
}

export type ExamGradingStatus = "auto" | "pending" | "graded";

export interface ExamAttemptInfo {
  id: string;
  examId: string;
  attemptNumber: number;
  status: "in_progress" | "submitted" | "expired" | "abandoned";
  startedAt: number;
  deadlineAt: number;
  submittedAt: number | null;
  timeSpentMs: number | null;
  scorePercent: number | null;
  correctCount: number | null;
  totalQuestions: number | null;
  autoSubmitted: boolean;
  /** 'pending' = written answers await the teacher's grade (score provisional). */
  gradingStatus?: ExamGradingStatus;
}

/** EMQ linkage: stems of one set share an option list, the theme banner
 *  stays visible above every stem (mirrors the QBank session renderer). */
export interface ExamEmqLinkage {
  setId: string;
  theme: string;
  instruction?: string;
  index: number;
  total: number;
}

/** Passage context attached to passage-backed questions. */
export interface ExamPassageContext {
  content: string;
  images?: unknown;
}

/** An item as served during an attempt: stem + options + images only —
 *  never the answer key, explanation, model answer or rubric. */
export interface ExamQuestionSanitized {
  id: string;
  type: ExamItemType;
  question: string;
  images?: unknown;
  /** UWorld-style exhibits (HTML tables, documents, media, iframes). */
  exhibits?: unknown;
  /** Absent on written items. */
  options?: string[];
  /** EMQ items only. */
  emq?: ExamEmqLinkage;
  /** Passage items only. */
  passage?: ExamPassageContext;
  /** Written items only. */
  wordLimit?: number;
}

export interface ExamStartPayload {
  attempt: ExamAttemptInfo;
  exam: ExamSummary;
  questions: ExamQuestionSanitized[];
  /** Autosaved answers for a resumed attempt (questionId → choice | text). */
  savedAnswers: Record<string, ExamAnswerValue>;
  /**
   * Option permutation for an attempt whose answer choices are shuffled:
   * questionId → perm where `perm[displayIndex] = originalIndex`. The
   * browser works in display space; the server grades in original space, so
   * the chosen index is converted on the way out.
   */
  optionOrder?: Record<string, number[]>;
  assetBase: string;
  assetTicket: string;
  serverTime: number;
}

export interface ExamResultSummary {
  attemptId: string;
  examId: string;
  title: string;
  scorePercent: number | null;
  correctCount: number | null;
  totalQuestions: number | null;
  passingPercent: number | null;
  showAnswers: "full" | "score_only";
  submittedAt: number | null;
  timeSpentMs: number | null;
  autoSubmitted: boolean;
  attemptNumber: number;
  gradingStatus?: ExamGradingStatus;
  /** Attempt state — absent on pre-tries feeds (older cached bundles):
   *  in_progress rows are live tries (resume), not results. */
  status?: "in_progress" | "submitted" | "expired";
  /** Whether the OWNING exam has released results. */
  examReleased?: boolean;
  startedAt?: number | null;
  deadlineAt?: number | null;
}

/** Per-item review, only when the exam releases full answers. Written items
 *  additionally carry the student's own text, the model answer, the rubric,
 *  the awarded score and the teacher's feedback. */
export interface ExamResultQuestion {
  id: string;
  type: ExamItemType;
  question: string;
  images?: unknown;
  passage?: ExamPassageContext;
  emq?: ExamEmqLinkage;
  chosen: number | string | null;
  correct: boolean | null;
  score: number | null;
  feedback: string | null;
  /** Written items: true while the teacher's grade is still pending. */
  pending?: boolean;
  options?: string[];
  answer?: number;
  explanation?: string;
  explanationImages?: unknown;
  exhibits?: unknown;
  modelAnswer?: string;
  rubric?: string[];
  wordLimit?: number;
}

export interface ExamAttemptResult {
  attempt: ExamAttemptInfo;
  exam?: { id: string; title: string; language?: string } | null;
  released: boolean;
  resultsPending?: boolean;
  scorePercent?: number | null;
  correctCount?: number | null;
  totalQuestions?: number | null;
  passingPercent?: number | null;
  passed?: boolean | null;
  gradingStatus?: ExamGradingStatus;
  /** True while written answers still await the teacher's grade. */
  gradingPending?: boolean;
  questions?: ExamResultQuestion[];
  assetBase?: string;
  assetTicket?: string;
  serverTime: number;
}

/** List exams visible to the signed-in student. Null when cloud is off.
 *  notConfigured: the instance's dedicated exams DB is not bound. */
export async function listExams(): Promise<{ exams: ExamSummary[]; folders?: ExamFolderInfo[]; serverTime: number; notConfigured?: boolean } | null> {
  const session = readCloudSession();
  if (!session) return null;
  try {
    return await requestWithAuthRetry<{ exams: ExamSummary[]; folders?: ExamFolderInfo[]; serverTime: number }>("/v1/exams", { method: "GET" });
  } catch (error) {
    if (error instanceof CloudApiError && error.status === 404) return { exams: [], serverTime: Date.now() };
    throw error;
  }
}

/** Every released result of mine (drives the tracker card + notifications). */
export async function fetchExamResults(): Promise<{ results: ExamResultSummary[]; serverTime: number } | null> {
  const session = readCloudSession();
  if (!session) return null;
  try {
    return await requestWithAuthRetry<{ results: ExamResultSummary[]; serverTime: number }>("/v1/exams/results", { method: "GET" });
  } catch (error) {
    if (error instanceof CloudApiError && error.status === 404) return { results: [], serverTime: Date.now() };
    throw error;
  }
}

/** Start a new attempt (or resume an in-progress one — the worker decides). */
export async function startExamAttempt(examId: string): Promise<ExamStartPayload> {
  return requestWithAuthRetry<ExamStartPayload>(`/v1/exams/${encodeURIComponent(examId)}/start`, { method: "POST" });
}

/** Re-fetch an attempt's runtime state (used after a reload). */
export async function fetchExamAttempt(examId: string, attemptId: string): Promise<ExamStartPayload> {
  return requestWithAuthRetry<ExamStartPayload>(`/v1/exams/${encodeURIComponent(examId)}/attempts/${encodeURIComponent(attemptId)}`, { method: "GET" });
}

/** Autosave in-progress answers (throttled by the caller; ~20s). Choice
 *  indexes for MCQ/EMQ/passage items, free text for written items. */
export async function saveExamProgress(examId: string, attemptId: string, answers: Record<string, ExamAnswerValue>): Promise<{ ok: boolean; savedAt: number }> {
  return requestWithAuthRetry<{ ok: boolean; savedAt: number }>(`/v1/exams/${encodeURIComponent(examId)}/attempts/${encodeURIComponent(attemptId)}/progress`, {
    method: "PUT",
    body: JSON.stringify({ answers }),
  });
}

/** Final submit. Server grades; the score is only returned when released. */
export async function submitExamAttempt(
  examId: string,
  attemptId: string,
  answers: Record<string, ExamAnswerValue>,
): Promise<{ ok: boolean; attempt: ExamAttemptInfo; released: boolean; scorePercent?: number; correctCount?: number; totalQuestions?: number }> {
  return requestWithAuthRetry(`/v1/exams/${encodeURIComponent(examId)}/attempts/${encodeURIComponent(attemptId)}/submit`, {
    method: "POST",
    body: JSON.stringify({ answers }),
  });
}

/** The released verdict for one attempt (score + optional per-question review). */
export async function fetchExamAttemptResult(examId: string, attemptId: string): Promise<ExamAttemptResult> {
    return requestWithAuthRetry<ExamAttemptResult>(`/v1/exams/${encodeURIComponent(examId)}/attempts/${encodeURIComponent(attemptId)}/result`, { method: "GET" });
}

/* ── Guest presence ──
 * Local-only guests have no account row, so the admin panel can't count
 * them from the users table. Guests report {aid, displayName} (throttled
 * client-side to ~once/day) through this pre-auth endpoint; the worker
 * stores it in guest_presence for the admin stats + users endpoints.
 * Throws on failure — callers treat it as best-effort.
 */
export async function reportGuestPresence(aid: string, displayName: string): Promise<void> {
  // The worker now writes this row only for a caller holding a guest
  // credential, and it keys the row on the credential's id (not the body's).
  if (!guestCredentialHeaders()["x-osler-guest"]) await ensureGuestCredential();
  await request("/v1/guest/presence", {
    method: "POST",
    body: JSON.stringify({ aid, displayName }),
    headers: guestCredentialHeaders(),
  });
}

/* ── Support tickets ──
 * Filed from Settings / QBank question reports / Library article reports.
 * The client generates the id so its local receipt merges cleanly with the
 * server's status updates. Delivery requires cloud to be configured; the
 * support lib keeps an offline receipt and marks it unsynced otherwise.
 */

export async function submitSupportTicket(input: {
  id: string;
  source: string;
  category: string;
  subject: string;
  message: string;
  context?: Record<string, unknown>;
  accessToken?: string;
  /** Guest follow-ups: the root thread's token, so the Worker can verify the
   *  caller may append to the thread named in context.threadId. */
  threadAccessToken?: string;
}): Promise<{ accessToken?: string; ticketNo?: number }> {
  const session = readCloudSession();
  return request<{ accessToken?: string; ticketNo?: number }>("/v1/support/tickets", { method: "POST", body: JSON.stringify(input) }, session?.token);
}
export interface SupportThreadSummary {
  id: string;
  /** The human-facing ticket number (bare digits), when the Worker has one. */
  ticketNo?: number | null;
  userId: string | null;
  source: string;
  category: string;
  subject: string;
  status: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  context: unknown;
  messages?: SupportMessage[];
}

export interface SupportMessage {
  id: string;
  threadId: string;
  authorType: "user" | "admin";
  authorId: string | null;
  message: string;
  createdAt: number;
  deletedAt: number | null;
}

export interface SupportThreadResponse {
  thread: SupportThreadSummary;
  messages: SupportMessage[];
}

export async function fetchSupportThreads(cursor = "", accessTokens: Record<string, string> = {}): Promise<{ threads: SupportThreadSummary[]; nextCursor: string | null } | null> {
  const session = readCloudSession();
  if (!session) {
    if (!Object.keys(accessTokens).length) return null;
    // The worker honours the first 20 body-token entries (the seam and the
    // route share that cap); sending more only inflates a body neither
    // side will read past the cap.
    const capped = Object.fromEntries(Object.entries(accessTokens).slice(0, 20));
    return request<{ threads: SupportThreadSummary[]; nextCursor: string | null }>("/v1/support/threads", { method: "POST", body: JSON.stringify({ accessTokens: capped }) });
  }
  const qs = new URLSearchParams({ limit: "50" });
  if (cursor) qs.set("cursor", cursor);
  return request<{ threads: SupportThreadSummary[]; nextCursor: string | null }>(`/v1/support/threads?${qs}`, {}, session.token);
}

export async function fetchSupportThread(threadId: string, accessToken?: string): Promise<SupportThreadResponse | null> {
  const session = readCloudSession();
  if (!session && !accessToken) return null;
  return request<SupportThreadResponse>(`/v1/support/threads/${encodeURIComponent(threadId)}`, {}, session?.token, accessToken ? { "x-support-token": accessToken } : undefined);
}


/** The signed-in user's tickets. Returns null when there is no cloud session
 *  (guests keep their receipts locally only). Throws on transport failure. */
export async function fetchMySupportTickets(): Promise<unknown[] | null> {
  const session = readCloudSession();
  if (!session) return null;
  const result = await request<{ tickets: unknown[] }>("/v1/support/tickets", { method: "GET" }, session.token);
  return result.tickets;
}

/** Fetch status and replies for specific ticket receipts (used for guests or
 *  verifying locally filed ticket status). Returns null on failure. */
export async function fetchSupportTicketsStatus(ids: string[], accessTokens: Record<string, string> = {}): Promise<unknown[] | null> {
  if (!ids.length) return [];
  try {
    const session = readCloudSession();
    const result = await request<{ tickets: unknown[] }>(
      "/v1/support/tickets/status",
      // Ids keep the wider list (a session caller is scoped by the session);
      // body tokens are capped at the 20 entries the worker honours.
      { method: "POST", body: JSON.stringify({ ids: ids.slice(0, 200), accessTokens: Object.fromEntries(Object.entries(accessTokens).slice(0, 20)) }) },
      session?.token,
    );
    return result.tickets;
  } catch {
    return null;
  }
}

/* ── Cloud sync ──────────────────────────────────────────────────────────── */

const CLOUD_SYNC_PREF = "cloud-sync-enabled";
let syncEnabledPref = true;

/** Whether cloud sync is enabled on this device. It defaults to enabled so
 * every signed-in user is protected automatically; only an explicit `false`
 * preference opts out. The sync loop remains event-driven and rate-limited,
 * so an idle device does not create recurring transfer traffic. */
export async function getCloudSyncEnabled(): Promise<boolean> {
  try {
    syncEnabledPref = (await settings.get(CLOUD_SYNC_PREF)) !== "false";
  } catch {
    syncEnabledPref = true;
  }
  return syncEnabledPref;
}

/** Window event fired by `setCloudSyncEnabled` (detail: { enabled }) so the
 *  session provider can start/stop the sync loop live, without a reload. */
export const CLOUD_SYNC_PREF_EVENT = "osler-cloud-sync-pref";

export async function setCloudSyncEnabled(value: boolean): Promise<void> {
  syncEnabledPref = value;
  try {
    await settings.set(CLOUD_SYNC_PREF, value ? "true" : "false");
  } catch { /* private mode — session-scoped only */ }
  try {
    window.dispatchEvent(new CustomEvent(CLOUD_SYNC_PREF_EVENT, { detail: { enabled: value } }));
  } catch { /* ignore */ }
  // Push the settings doc immediately so another device's next login sees
  // the new value without waiting for the debounced sync loop (which may
  // not even be running on this device if the user just enabled sync).
  try {
    const session = readCloudSession();
    if (session?.token) {
      void (async () => {
        try {
          await storage.ensureCacheHydrated();
          const payload = storage.exportSyncSnapshot(["settings"] as SyncKind[]);
          await request("/v1/sync", { method: "PUT", body: JSON.stringify(payload) }, session.token);
        } catch {}
      })();
    }
  } catch {}
}

let stopSync: (() => void) | null = null;
let forceSync: (() => void) | null = null;

/** Last known cloud storage usage (reported by the worker's GET /v1/sync). */
let syncQuota: { usedBytes: number; limitBytes: number } | null = null;

const EVENT_TO_KIND: Record<string, SyncKind> = {
  "osler-progress-changed": "qbank",
  "osler-flashcard-changed": "flashcards",
  "osler-sessions-changed": "sessions",
  "osler-notes-changed": "notes",
  "osler-article-highlights-changed": "articleHighlights",
  "osler-bookmarks-changed": "bookmarks",
  "osler-video-watch-changed": "videos",
  "osler-video-progress-changed": "videoProgress",
  "osler-achievements-changed": "achievements",
  "osler-settings-changed": "settings",
  "osler-quiz-settings-changed": "settings",
  "osler-tracker-changed": "tracker",
  "osler-annotations-changed": "annotations",
};

export function getSyncQuota(): { usedBytes: number; limitBytes: number } | null {
  return syncQuota;
}

export type CloudSyncStatus = "off" | "synced" | "syncing" | "offline" | "error";

let lastSyncStatus: CloudSyncStatus = "off";

/** Publish a sync-status transition to the UI (shell dot + status card) and
 *  cache it so late-mounting surfaces can initialize truthily. */
export function notifySyncStatus(state: CloudSyncStatus, syncedAt?: number): void {
  lastSyncStatus = state;
  window.dispatchEvent(new CustomEvent("osler-cloud-sync-status", { detail: { state, ...(syncedAt != null ? { syncedAt } : {}) } }));
}

export function getSyncStatus(): CloudSyncStatus {
  return lastSyncStatus;
}

export function syncCloudNow(): void {
  forceSync?.();
}

export function startCloudSync(session: CloudSession): () => void {
  stopSync?.();
  let stopped = false;
  let currentSession = session;

  const loadPersistedDirtyKinds = (): Set<SyncKind> => {
    try {
      const raw = readLocal(DIRTY_KINDS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return new Set(parsed.filter((k) => (SYNC_KINDS as readonly string[]).includes(k)));
      }
    } catch {}
    return new Set<SyncKind>();
  };

  const persistDirtyKinds = (set: Set<SyncKind>) => {
    try {
      if (set.size === 0) removeLocal(DIRTY_KINDS_STORAGE_KEY);
      else writeLocal(DIRTY_KINDS_STORAGE_KEY, JSON.stringify(Array.from(set)));
    } catch {}
  };

  const dirtyKinds = loadPersistedDirtyKinds();
  const dirtyKindsDuringSync = new Set<SyncKind>();
  let syncing = false;
  let pokePending = false;
  // Union of kinds announced by realtime pokes since the last cycle — lets a
  // poke pull GET exactly what changed instead of HEADing the server first.
  const pokeKindsBuffer = new Set<SyncKind>();
  let pokeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSyncAt = 0;
  const serverUpdatedAt: Record<string, number> = {};
  let retryCount = 0;
  // One-shot delay (ms) set by the 429 branch below: the server's own
  // Retry-After hint wins over the exponential guess for exactly one retry,
  // so a throttled herd spreads out instead of marching in lockstep.
  let retryDelayOverrideMs = 0;
  // Quarantine cooldowns for kinds the server structurally refused (invalid
  // records container → 400 or a per-kind `errors` entry). Refused kinds stay
  // dirty (nothing is lost) but are excluded from push payloads until the
  // cooldown lapses — an unchanged payload can never succeed, so backoff
  // retries would just hammer the worker forever.
  const quarantineUntil: Partial<Record<SyncKind, number>> = {};
  let lastQuarantineNotify = 0;
  // Kinds carried by the most recent push attempt (updated right before the
  // PUT) — the 400 catch quarantines exactly these, never the whole set.
  let attemptedPushKinds: SyncKind[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Set when a cycle must reconcile against the server's full kind-timestamp
  // list first (startup, Sync Now, offline→online, 401/409 recovery): run the
  // HEAD → pull → push sequence instead of the cheaper targeted pull / direct push.
  let forceReconcile = dirtyKinds.size > 0;

  const ingestQuota = (quota?: { usedBytes?: number; limitBytes?: number }) => {
    if (typeof quota?.usedBytes === "number" && typeof quota.limitBytes === "number") {
      syncQuota = { usedBytes: quota.usedBytes, limitBytes: quota.limitBytes };
      window.dispatchEvent(new CustomEvent("osler-cloud-sync-quota", { detail: syncQuota }));
    }
  };

  /** GET the given kinds (deduped, config-gated) and merge them locally. */
  const pullKinds = async (kinds: SyncKind[]): Promise<void> => {
    const pullable = Array.from(new Set(kinds)).filter(pullableKind);
    if (pullable.length === 0) return;
    const remote = await request<Record<string, { records: Record<string, unknown>; updatedAt: number }>>(`/v1/sync?kinds=${pullable.join(",")}`, {}, currentSession.token);
    if (!getConfig().cloud.syncQbank) delete remote.qbank;
    if (!getConfig().cloud.syncFlashcards) delete remote.flashcards;
    if (!getConfig().cloud.syncContent) {
      delete remote.sessions;
      delete remote.notes;
      delete remote.articleHighlights;
      delete remote.bookmarks;
    }
    await storage.mergeCloudSnapshot(remote);
    for (const kind of SYNC_KINDS) {
      if (remote[kind]) serverUpdatedAt[kind] = remote[kind]?.updatedAt ?? 0;
    }
  };

  const runSync = async (pullOnly = false, pokeKinds?: SyncKind[]) => {
    // A poked pull whose debounce timer fires while another cycle is running
    // must not lose the kinds it announced: re-buffer them and let the
    // running cycle's finally drain the buffer, so the other device's change
    // always converges instead of waiting for the next foreground reconcile.
    if (pokeKinds && pokeKinds.length && (syncing || stopped)) {
      for (const kind of pokeKinds) pokeKindsBuffer.add(kind);
      pokePending = true;
      return;
    }
    if (stopped || syncing) return;
    if (!pullOnly && dirtyKinds.size === 0) return;
    if (!navigator.onLine) {
      notifySyncStatus("offline");
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void runSync(pullOnly, pokeKinds), SYNC_DEBOUNCE_MS);
      return;
    }
    const sinceLastSync = Date.now() - lastSyncAt;
    if (sinceLastSync < MIN_SYNC_INTERVAL_MS) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void runSync(pullOnly, pokeKinds), MIN_SYNC_INTERVAL_MS - sinceLastSync);
      return;
    }
    syncing = true;
    dirtyKindsDuringSync.clear();
    const kindsToPush = new Set(dirtyKinds);
    notifySyncStatus("syncing");
    try {
      await storage.ensureCacheHydrated();

      if (sessionNeedsRefresh(currentSession)) {
        const refreshed = await restoreCloudSession(currentSession);
        if (refreshed) currentSession = refreshed;
      }

      // 1. Pull.
      //   - Poke pulls know exactly which kinds changed — GET them directly,
      //     no HEAD round-trip.
      //   - Reconcile cycles (startup, Sync Now, offline→online, 401/409
      //     recovery, foreground backstop) HEAD the server for the
      //     authoritative per-kind timestamps, then pull only what's stale.
      //   - Plain push cycles skip the HEAD entirely: the server merge is
      //     monotonic, so pushing without pulling never loses data — a stale
      //     push is either merged losslessly or rejected via the
      //     x-sync-since-* 409 below, which re-enters a reconcile cycle.
      const poked = pokeKinds?.filter((kind) => (SYNC_KINDS as readonly string[]).includes(kind)) ?? [];
      if (forceReconcile || (pullOnly && poked.length === 0)) {
        const head = await request<{
          timestamps?: Record<string, number>;
          quota?: { usedBytes: number; limitBytes: number };
        }>("/v1/sync?head=true", {}, currentSession.token);

        ingestQuota(head.quota);

        const remoteTimestamps = head.timestamps || {};
        const kindsToPull: SyncKind[] = [];
        for (const kind of SYNC_KINDS) {
          const remoteTime = remoteTimestamps[kind] ?? 0;
          const localServerTime = serverUpdatedAt[kind] ?? 0;
          if (remoteTime > localServerTime && pullableKind(kind)) {
            kindsToPull.push(kind);
          }
        }

        if (kindsToPull.length > 0) {
          await pullKinds(kindsToPull);
        } else {
          for (const kind of SYNC_KINDS) {
            if (remoteTimestamps[kind] != null) serverUpdatedAt[kind] = remoteTimestamps[kind];
          }
        }
        forceReconcile = false;
      } else if (poked.length > 0) {
        await pullKinds(poked);
      }

      // 3. Selective Push — direct PUT with per-kind optimistic concurrency
      // headers (the HEAD the old flow ran first was only metadata).
      if (kindsToPush.size > 0) {
        const activeKindsToPush: SyncKind[] = [];
        for (const kind of kindsToPush) {
          if (pullableKind(kind)) activeKindsToPush.push(kind);
          // Gated off on this instance — it can never be pushed here, so
          // drop it instead of retry-looping forever.
          else dirtyKinds.delete(kind);
        }

        if (activeKindsToPush.length > 0) {
          // Quarantine filter: structurally-refused kinds sit out this cycle
          // (still dirty — they retry once per cooldown expiry or when a new
          // local change re-dirties them).
          const nowMs = Date.now();
          const pushableKinds = activeKindsToPush.filter((kind) => (quarantineUntil[kind] ?? 0) <= nowMs);

          if (pushableKinds.length === 0) {
            // Every active kind is quarantined — nothing to send, so the cycle
            // is done rather than a no-op request. Surface the reason once per
            // cooldown so the widget doesn't silently claim "synced".
            if (nowMs - lastQuarantineNotify > QUARANTINE_RETRY_DELAY_MS) {
              lastQuarantineNotify = nowMs;
              window.dispatchEvent(new CustomEvent("osler-cloud-sync-error", { detail: { error: "Sync push refused: some data was rejected by the server" } }));
            }
            notifySyncStatus("offline");
          } else {
            const headers: Record<string, string> = {};
            for (const kind of pushableKinds) {
              if (serverUpdatedAt[kind] > 0) headers[`x-sync-since-${kind}`] = String(serverUpdatedAt[kind]);
            }
            // Lets the realtime hub skip this connection when poking (it just
            // pushed; it doesn't need to pull its own change back).
            headers["x-osler-realtime-conn"] = getRealtimeConnId();
            // Tracker records push per-record: once the server has a baseline,
            // carry only the locally-dirtied records instead of the whole kind
            // doc. Records re-edited between take and clear re-enter the dirty
            // set (see tracker.takeDirty/clearDirty), so nothing is lost.
            let trackerTake: Record<string, number> | null = null;
            if (pushableKinds.includes("tracker")) {
              trackerTake = tracker.takeDirty();
              if (serverUpdatedAt.tracker > 0 && Object.keys(trackerTake).length === 0) {
                // Ghost dirty flag: dirtyKinds says tracker changed but the
                // per-record queue is empty. Two causes — everything already
                // carried remotely (typical), or the queue was lost on a
                // reload (trackerDirty is in-memory, dirtyKinds is persisted).
                // An empty kind entry used to fall through to a blank body the
                // worker answers 400 — never self-healing. Push the whole kind
                // instead: the server merge is a no-op for records that already
                // match, and either way the response refreshes the baseline and
                // the kind leaves the dirty set. The (empty) queue is not
                // cleared, so genuinely new edits still re-enter it after.
                trackerTake = null;
              }
            }
            const payload = storage.exportSyncSnapshot(
              pushableKinds,
              trackerTake && serverUpdatedAt.tracker > 0 ? { trackerIds: Object.keys(trackerTake) } : undefined,
            );
            attemptedPushKinds = [...pushableKinds];
            const pushedResult = await request<Record<string, { records: Record<string, unknown>; updatedAt: number }> & { quota?: { usedBytes: number; limitBytes: number }; errors?: Record<string, string> }>("/v1/sync", {
              method: "PUT",
              headers,
              timeoutMs: SYNC_PUSH_TIMEOUT_MS,
              body: JSON.stringify(payload),
            }, currentSession.token);

            let quarantined = false;
            for (const kind of pushableKinds) {
              // Per-kind structural refusal rides the 200 envelope: keep the
              // kind dirty and quarantine it instead of marking it synced.
              if (pushedResult.errors?.[kind]) {
                quarantineUntil[kind] = Date.now() + QUARANTINE_RETRY_DELAY_MS;
                quarantined = true;
                continue;
              }
              if (pushedResult[kind]?.updatedAt) {
                serverUpdatedAt[kind] = pushedResult[kind].updatedAt;
              }
              dirtyKinds.delete(kind);
            }
            if (trackerTake) tracker.clearDirty(trackerTake);
            ingestQuota(pushedResult.quota);
            lastSyncAt = Date.now();
            // A refused kind means this cycle did not land everything: the
            // card must not say "synced" while that kind sits only on this
            // device, so it reports a failure and keeps the last good time.
            notifySyncStatus(quarantined ? "error" : "synced", quarantined ? undefined : lastSyncAt);
          }
        } else {
          // Every requested kind is gated off on this instance — nothing
          // left to push, so the cycle is done, not stuck.
          lastSyncAt = Date.now();
          notifySyncStatus("synced", lastSyncAt);
        }
      } else {
        // Pull-only cycle (startup / poke / foreground backstop): the pull
        // above already converged state, so report completion instead of
        // leaving the UI in "syncing" until the next push happens.
        lastSyncAt = Date.now();
        notifySyncStatus("synced", lastSyncAt);
      }

      for (const kind of dirtyKindsDuringSync) {
        dirtyKinds.add(kind);
      }
      retryCount = 0;
    } catch (error) {
      if (error instanceof CloudApiError) {
        if (error.status === 401) {
          // The access token is dead — try both rotation paths before
          // declaring the session over. Only an AUTHORITATIVE rejection
          // (server said the credential itself is invalid) signs the user
          // out; a network blip mid-rotation must never discard a session
          // that is still valid server-side.
          let refreshed: CloudSession | null = null;
          let dead = false;
          try {
            refreshed = await rotateSessionOrThrow(currentSession);
          } catch (err) {
            if (!isAuthoritativeAuthFailure(err)) {
              // Transient (offline / 5xx): back off and retry — the session
              // may still be fine. Fall through to the retry scheduler below
              // without clearing anything.
            } else {
              // Access rotation authoritatively rejected — the long-lived
              // refresh token is the last chance (e.g. per-session revoke
              // from another device keeps the refresh path alive).
              const token = readRefreshToken();
              if (token) {
                try {
                  refreshed = await rotateViaRefreshTokenOrThrow(token);
                } catch (err2) {
                  dead = isAuthoritativeAuthFailure(err2);
                }
              } else {
                dead = true;
              }
            }
          }
          if (refreshed) {
            currentSession = refreshed;
            for (const kind of Object.keys(serverUpdatedAt)) serverUpdatedAt[kind] = 0;
            for (const kind of SYNC_KINDS) dirtyKinds.add(kind as SyncKind);
            lastSyncAt = 0;
            forceReconcile = true;
          } else if (dead) {
            // Irreversible expiry (revoked everywhere / password changed /
            // year-old abandoned token): broadcast "expired" (not "logout")
            // so sibling tabs attempt their own silent rotation first.
            clearCloudSession({ notify: "expired" });
            window.dispatchEvent(new CustomEvent("osler-cloud-session-expired"));
            stopped = true;
          } else {
            // Transient failure — the `finally` block below re-queues the
            // still-dirty kinds on the exponential backoff path; surface
            // the offline state so the shell dot doesn't stick on syncing.
            notifySyncStatus("offline");
          }
        } else if (error.status === 409) {
          // Our per-kind baselines are stale — re-fetch everything before the
          // next direct push instead of 409-looping on it.
          for (const kind of Object.keys(serverUpdatedAt)) serverUpdatedAt[kind] = 0;
          for (const kind of SYNC_KINDS) dirtyKinds.add(kind as SyncKind);
          lastSyncAt = 0;
          forceReconcile = true;
        } else if (error.status === 413) {
          // The per-user storage ceiling (25MB by default). This only clears
          // when the user frees space, so the 30s expo retry would just hammer
          // a permanent refusal forever. Back way off, keep everything dirty so
          // the data lands the moment space frees, and surface the reason once
          // per session — otherwise the widget sits on "offline" with no hint
          // why.
          //
          // An oversized DOCUMENT is not this case: the worker answers that
          // with 400 ("too large after merge") and the 400 branch below
          // quarantines the kind. Segmented kinds no longer hit either — they
          // split into another row — so what reaches here is the user's own
          // quota, and the fix is deleting progress, not deleting records.
          retryDelayOverrideMs = QUOTA_RETRY_DELAY_MS;
          notifySyncStatus("offline");
          window.dispatchEvent(new CustomEvent("osler-cloud-sync-error", { detail: { error: error.message, status: 413, planLimit: error.meta?.planLimit, usedBytes: error.meta?.usedBytes } }));
        } else if (error.status === 429) {
          // Throttled: defer to the server's Retry-After when present (±20%
          // jitter so a herd doesn't return in lockstep), else the backoff
          // path below. Kept dirty so nothing is lost.
          const hint = typeof error.retryAfterMs === "number" ? error.retryAfterMs : Math.min(RETRY_BASE_MS * 2 ** retryCount, RETRY_MAX_MS);
          const jittered = hint * (0.8 + Math.random() * 0.4);
          retryDelayOverrideMs = Math.min(Math.max(1_000, Math.round(jittered)), RETRY_MAX_MS);
          notifySyncStatus("offline");
        } else if (error.status === 400) {
          // Structural refusal (invalid progress document): the unchanged
          // payload can never succeed, so quarantining beats the 30s backoff
          // hammer. Kinds stay dirty — the cooldown expiry or the next local
          // change retries them once per cycle.
          for (const kind of attemptedPushKinds) quarantineUntil[kind] = Date.now() + QUARANTINE_RETRY_DELAY_MS;
          if (Date.now() - lastQuarantineNotify > QUARANTINE_RETRY_DELAY_MS) {
            lastQuarantineNotify = Date.now();
            window.dispatchEvent(new CustomEvent("osler-cloud-sync-error", { detail: { error: error.message, status: 400 } }));
          }
          notifySyncStatus("offline");
        }
      } else {
        notifySyncStatus("offline");
      }
    } finally {
      syncing = false;
      persistDirtyKinds(dirtyKinds);
      // A poke arrived while this cycle was running — one deferred cycle
      // covers it (and any kinds it announced).
      const pendingPokeKinds = Array.from(pokeKindsBuffer);
      pokeKindsBuffer.clear();
      pokePending = false;
      if (!stopped && navigator.onLine && (pendingPokeKinds.length > 0 || dirtyKinds.size > 0)) {
        if (timer) clearTimeout(timer);
        if (dirtyKinds.size > 0) {
          const backoff = retryDelayOverrideMs > 0
            ? retryDelayOverrideMs
            : Math.min(RETRY_BASE_MS * 2 ** retryCount, RETRY_MAX_MS);
          retryDelayOverrideMs = 0;
          retryCount += 1;
          timer = setTimeout(() => void runSync(false, pendingPokeKinds), backoff);
        } else {
          // Poke/pull-only cycle: honor a 429 hint here too, then clear it.
          // The override used to be consumed only by the dirty-push branch, so
          // a throttled poke-pull retried on a fixed 1s timer (re-hammering the
          // window the server asked it to leave) while the stale hint leaked
          // into a later unrelated push cycle.
          const backoff = retryDelayOverrideMs > 0 ? retryDelayOverrideMs : 1_000;
          retryDelayOverrideMs = 0;
          timer = setTimeout(() => void runSync(true, pendingPokeKinds), backoff);
        }
      }
    }
  };

  const schedule = (e?: Event) => {
    if (e && e.type in EVENT_TO_KIND) {
      const kind = EVENT_TO_KIND[e.type];
      dirtyKinds.add(kind);
      dirtyKindsDuringSync.add(kind);
    } else {
      for (const kind of SYNC_KINDS) {
        dirtyKinds.add(kind as SyncKind);
        dirtyKindsDuringSync.add(kind as SyncKind);
      }
    }
    persistDirtyKinds(dirtyKinds);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void runSync(), SYNC_DEBOUNCE_MS);
  };

  // Coming back online must re-sync in BOTH directions — changes pushed by
  // other devices while offline are only discovered by a reconcile.
  const onOnline = () => {
    forceReconcile = true;
    schedule();
  };

  // One pull when the tab returns to the foreground — a backstop for pokes
  // missed while hidden/offline. Event-driven, not a cadence: an idle visible
  // tab makes no sync requests, and quick app-switches within
  // FOREGROUND_PULL_MIN_MS of the last sync make none either (pokes and
  // pushes keep data fresh in between; "Sync Now" bypasses the throttle).
  const onVisible = () => {
    if (document.visibilityState === "visible" && !syncing && Date.now() - lastSyncAt >= FOREGROUND_PULL_MIN_MS) {
      void runSync(true);
    }
  };

  const syncEvents = Object.keys(EVENT_TO_KIND);
  for (const event of syncEvents) window.addEventListener(event, schedule);
  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisible);

  // The live socket IS the pull signal now: a poke from another device
  // triggers an instant pull, and the socket closes whenever the tab hides,
  // goes offline, or hits Data Saver. Nothing polls on a timer — sync only
  // runs here because the user opted in upstream (session provider).
  startRealtime({
    isEnabled: () => syncEnabledPref && !stopped,
    getApiUrl: () => resolvedApiUrl(),
    getAccessToken: () => currentSession?.token ?? null,
    onSupportPoke: (threadId) => {
      window.dispatchEvent(new CustomEvent("osler-support-poke", { detail: { threadId } }));
    },
    onExamPoke: (examId) => {
      // Exam state lives outside the sync kinds: the poke just tells the
      // exams store + notification poller to re-pull. Best-effort dynamic
      // import avoids a static cycle (exams.ts imports cloud.ts).
      window.dispatchEvent(new CustomEvent("osler-exam-poke", { detail: { examId } }));
      void import("@/lib/osler/exams").then((m) => {
        void m.refreshExamsCache();
      }).catch(() => {});
    },
    onContentPoke: (version) => {
      // A publish is a cue to drop cached hubs/manifests. The version poll
      // would pick it up within 180s; the poke makes it immediate.
      window.dispatchEvent(new CustomEvent("osler-content-poke", { detail: { version } }));
      void import("@/lib/osler/content-version").then((m) => m.invalidateContentVersion()).catch(() => {});
    },
    onSyncPoke: (kinds) => {
      for (const kind of kinds) {
        if ((SYNC_KINDS as readonly string[]).includes(kind)) pokeKindsBuffer.add(kind as SyncKind);
      }
      if (syncing) {
        pokePending = true;
        return;
      }
      if (pokeTimer) clearTimeout(pokeTimer);
      pokeTimer = setTimeout(() => {
        pokeTimer = null;
        const poked = Array.from(pokeKindsBuffer);
        pokeKindsBuffer.clear();
        void runSync(true, poked);
      }, POKE_PULL_DEBOUNCE_MS);
    },
  });

  void runSync(true);

  forceSync = () => {
    for (const kind of SYNC_KINDS) dirtyKinds.add(kind as SyncKind);
    persistDirtyKinds(dirtyKinds);
    lastSyncAt = 0;
    retryCount = 0;
    forceReconcile = true;
    if (timer) clearTimeout(timer);
    void runSync();
  };

  stopSync = () => {
    stopped = true;
    persistDirtyKinds(dirtyKinds);
    if (timer) clearTimeout(timer);
    if (pokeTimer) {
      clearTimeout(pokeTimer);
      pokeTimer = null;
    }
    stopRealtime();
    for (const event of syncEvents) window.removeEventListener(event, schedule);
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisible);
    forceSync = null;
  };
  return stopSync;
}
