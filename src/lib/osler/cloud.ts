import { normalizeMyCohorts, type MyCohorts } from "./cohort-memberships";
import { swapLocalWithCloud } from "./cloud-swap";
import { capturedIdentityMayProceed, syncBlockedByAccountConflict } from "./account-conflict";
import { clearRememberedScope, rememberedScope, rememberScope, scopedPath } from "./scope-path";
import { syncDelayMs } from "./sync-schedule";
import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import {
  GOOGLE_HANDOFF_BIND_KEY,
  googleHandoffBindRecord,
  newGoogleHandoffBind,
} from "@/lib/osler/google-handoff";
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
import {
  HEAVY_SYNC_KINDS,
  advanceBaselineAfterPush,
  baselineFromPull,
  isHeavySyncKind,
  loadBaseline,
  planKindPush,
  saveBaseline,
  type BaselineIdentity,
  type HeavySyncKind,
  type SyncBaseline,
} from "./sync-baseline";

/** Set in sessionStorage when a stored cloud session could not be restored
 *  (revoked / expired beyond the refresh grace). The login screen reads and
 *  clears it to explain why the user was signed out. */
export const SESSION_EXPIRED_FLAG = "osler-cloud-session-expired";
const SYNC_DEBOUNCE_MS = 4_000;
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

/** One shared /v1/health answer for the login screen's two questions
 *  (Google? email code?): they fired concurrently on every boot and the
 *  browser HTTP cache cannot coalesce two in-flight misses, so each
 *  login paid two Worker invocations for one document. Cached for the
 *  60s the response itself promises; a failure is not cached. */
let healthCache: { at: number; status: { googleEnabled: boolean; emailCodeEnabled?: boolean } } | null = null;
let healthInFlight: Promise<{ googleEnabled: boolean; emailCodeEnabled?: boolean }> | null = null;

function cloudHealth(): Promise<{ googleEnabled: boolean; emailCodeEnabled?: boolean }> {
  if (healthCache && Date.now() - healthCache.at < 60_000) return Promise.resolve(healthCache.status);
  healthInFlight ??= request<{ googleEnabled: boolean; emailCodeEnabled?: boolean }>("/v1/health", { method: "GET" })
    .then((status) => {
      healthCache = { at: Date.now(), status };
      return status;
    })
    .finally(() => { healthInFlight = null; });
  return healthInFlight;
}

export async function cloudGoogleEnabled(): Promise<boolean> {
  const status = await cloudHealth();
  return status.googleEnabled;
}

/** Whether this instance can actually deliver a sign-in code. An older Worker
 *  does not report the field, and a missing field must hide the option rather
 *  than offer a form whose mail can never arrive. */
export async function cloudEmailCodeEnabled(): Promise<boolean> {
  const status = await cloudHealth();
  return status.emailCodeEnabled === true;
}

// Session persistence lives in ./cloud/session-store and is re-exported here,
// so every existing `from "@/lib/osler/cloud"` import keeps working unchanged.
export {
  REFRESH_AHEAD_MS,
  sessionNeedsRefresh,
  readStoredCloudSession,
  readCloudSession,
  currentCloudUserId,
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
  /** The batch the student picked; the Worker validates it against the
   *  registry and refuses a pick that is not on offer. An invite code
   *  decides instead when one is supplied. */
  cohortId?: string;
  semesterId?: string;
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
export interface GuestCohortOption {
  id: string;
  label: string;
  semesters: Array<{ id: string; slug: string; label: string }>;
}

/** Batches/semesters a guest may enter (GET /v1/cohorts). Empty on an
 *  instance with no guest-open registry rows — the picker hides itself. */
export async function fetchGuestCohorts(): Promise<GuestCohortOption[]> {
  try {
    const result = await request<{ cohorts?: GuestCohortOption[] }>("/v1/cohorts");
    return Array.isArray(result.cohorts) ? result.cohorts : [];
  } catch {
    return [];
  }
}

/** Batches a new account may choose (GET /v1/auth/signup-cohorts):
 *  active listed batches — guest-open does not gate enrolment, and a
 *  group cohort is never a signup pick. Empty hides the picker and
 *  registration lands in the default batch, as it always did. */
export async function fetchSignupCohorts(): Promise<GuestCohortOption[]> {
  try {
    const result = await request<{ cohorts?: GuestCohortOption[] }>("/v1/auth/signup-cohorts");
    return Array.isArray(result.cohorts) ? result.cohorts : [];
  } catch {
    return [];
  }
}

export async function verifyGuestTurnstile(
  turnstileToken: string,
  scope?: { cohort?: string; semester?: string },
): Promise<boolean> {
  const result = await request<{ ok: boolean; token?: string; expiresAt?: number }>("/v1/guest/verify", {
    method: "POST",
    body: JSON.stringify({ turnstileToken, cohort: scope?.cohort || undefined, semester: scope?.semester || undefined }),
  });
  // The same round trip issues the guest's content credential — content is for
  // students only, and a guest who just passed the bot check should not need a
  // second request (or a second challenge) to read a pack.
  adoptGuestCredential(result.token, result.expiresAt);
  return result.ok === true;
}

/** Mint a guest credential for a picked batch/semester (no Turnstile path). */
export async function mintGuestCredential(scope?: { cohort?: string; semester?: string }): Promise<boolean> {
  try {
    const result = await request<{ ok: boolean; token?: string; expiresAt?: number }>("/v1/guest/token", {
      method: "POST",
      body: JSON.stringify({ cohort: scope?.cohort || undefined, semester: scope?.semester || undefined }),
    });
    adoptGuestCredential(result.token, result.expiresAt);
    return result.ok === true;
  } catch {
    return false;
  }
}

/** One cohort an admin checked for this student (GET /v1/me/cohorts),
 *  with its open and requestable semesters. */
export type {
  MyCohortMembership,
  MyCohortSemester,
  MyCohorts,
  SemesterRequestStatus,
} from "./cohort-memberships";

/**
 * The cohorts this student belongs to and which one the session acts in.
 * Null when signed out, local-only, or the Worker predates the route —
 * the switcher hides itself rather than guessing a list. The answer is
 * normalised (`cohort-memberships.ts`) so a stale active pointer or a
 * duplicated/label-less row can never render as a blank dropdown.
 */
/* The switcher mounts twice in the app shell (desktop bar + mobile
 * bar), and each mount fetched the memberships on its own: two
 * identical authenticated GETs — each a session check plus a
 * memberships query on the Worker — on every app load, for a list
 * that changes only when an admin edits the checklist. Concurrent
 * callers now share one request, and the answer is memoised briefly
 * per session token so remounts do not refetch either. The memo is
 * keyed by token, so a different account on the same device never
 * sees the previous student's cohorts, and a switch updates the
 * memo's active pointer instead of refetching. */
const MY_COHORTS_MEMO_MS = 30_000;
let myCohortsMemo: { token: string; at: number; value: MyCohorts } | null = null;
let myCohortsInFlight: { token: string; promise: Promise<MyCohorts | null> } | null = null;

export async function fetchMyCohorts(): Promise<MyCohorts | null> {
  const session = readCloudSession();
  if (!session?.token) return null;
  const token = session.token;
  if (myCohortsMemo?.token === token && Date.now() - myCohortsMemo.at < MY_COHORTS_MEMO_MS) {
    return myCohortsMemo.value;
  }
  if (myCohortsInFlight?.token === token) return myCohortsInFlight.promise;
  const promise = (async (): Promise<MyCohorts | null> => {
    try {
      const result = normalizeMyCohorts(await request<unknown>("/v1/me/cohorts", {}, token));
      if (!result) return null;
      // A remembered scope the account no longer covers (an admin
      // unchecked that cohort, or another account signed in on this
      // tab) must not keep scoping requests into a refusal.
      const remembered = rememberedScope();
      if (remembered) {
        const membership = result.memberships.find((m) => m.cohortId === remembered.cohortId);
        const semesterOpen = !remembered.semesterId ||
          membership?.semesters.length === 0 ||
          membership?.semesters.some((sem) => sem.id === remembered.semesterId && sem.open);
        if (!membership || !semesterOpen) clearRememberedScope();
      }
      // Legacy unscoped progress belongs to the home batch; stamp it
      // there once so it cannot surface in a group cohort's same-uid
      // pack after a switch. Fire-and-forget: chrome must not wait.
      const primary = result.memberships.find((m) => m.isPrimary) ?? result.memberships[0];
      if (primary) {
        void storage.adoptLegacyProgress(primary.cohortId, primary.semesterId).catch(() => {});
      }
      myCohortsMemo = { token, at: Date.now(), value: result };
      return result;
    } catch {
      return null;
    } finally {
      if (myCohortsInFlight?.token === token) myCohortsInFlight = null;
    }
  })();
  myCohortsInFlight = { token, promise };
  return promise;
}

/**
 * Point this session at another checked cohort. The Worker refuses a
 * cohort the student is not a member of — switching is a pointer, never
 * a permission, and only an admin changes the checked set.
 */
export async function switchMyCohort(
  cohortId: string,
  semesterId?: string | null,
): Promise<{ cohort: string; semesterId: string | null }> {
  const session = readCloudSession();
  if (!session?.token) throw new CloudApiError(401, "Authentication required");
  const result = await request<{ ok: boolean; cohort: string; semesterId: string | null }>(
    "/v1/me/cohort",
    {
      method: "PUT",
      body: JSON.stringify(
        semesterId === undefined ? { cohort: cohortId } : { cohort: cohortId, semesterId },
      ),
    },
    session.token,
  );
  rememberScope({ cohortId: result.cohort, semesterId: result.semesterId });
  // Keep the memo truthful across the switch: the hard navigation that
  // follows drops module state anyway, but a caller that stays on the
  // page must not read the pre-switch active cohort back.
  if (myCohortsMemo?.token === session.token) {
    myCohortsMemo = {
      ...myCohortsMemo,
      value: {
        ...myCohortsMemo.value,
        activeCohortId: result.cohort,
        activeSemesterId: result.semesterId,
      },
    };
  }
  return result;
}

/**
 * Ask an admin to open another semester of a cohort this student already
 * belongs to (POST /v1/me/semester-request). Approval opens that
 * semester's content to the student; it never moves their enrolled
 * semester pointer, so this grants nothing by itself — the Worker
 * records the request and the seam decides once an admin approves.
 * The memo is updated in place so every mounted switcher (desktop bar
 * and mobile bar) shows the pending state without a refetch.
 */
export async function requestSemesterAccess(
  cohortId: string,
  semesterId: string,
): Promise<{ ok: boolean; requestStatus: string }> {
  const session = readCloudSession();
  if (!session?.token) throw new CloudApiError(401, "Authentication required");
  const result = await request<{ ok: boolean; status?: string; requestStatus?: string }>(
    "/v1/me/semester-request",
    { method: "POST", body: JSON.stringify({ cohortId, semesterId }) },
    session.token,
  );
  // "pending" is the standing request (created, or already pending —
  // the route is idempotent); "open" means an approval landed first
  // and there was nothing left to ask for.
  const requestStatus = result.status ?? result.requestStatus ?? "pending";
  if (myCohortsMemo?.token === session.token) {
    myCohortsMemo = {
      ...myCohortsMemo,
      value: {
        ...myCohortsMemo.value,
        memberships: myCohortsMemo.value.memberships.map((m) =>
          m.cohortId !== cohortId
            ? m
            : {
                ...m,
                semesters: m.semesters.map((s) =>
                  s.id !== semesterId
                    ? s
                    : requestStatus === "open"
                      ? { ...s, open: true, requestStatus: "approved" as const }
                      : { ...s, requestStatus: "pending" as const },
                ),
              },
        ),
      },
    };
  }
  return { ok: result.ok === true, requestStatus };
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

export function startGoogleLogin(
  returnTo?: string,
  inviteCode?: string,
  /** The batch/semester picked on the register form, parked on the OAuth
   *  state so a Google sign-up enrols where the student chose. */
  choice?: { cohortId?: string; semesterId?: string },
): void {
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
  const cohort = choice?.cohortId ? `&cohort=${encodeURIComponent(choice.cohortId)}` : "";
  const semester = choice?.semesterId ? `&semester=${encodeURIComponent(choice.semesterId)}` : "";
  // Bind the handoff to this browser: a fresh nonce is stored here and
  // echoed back in the callback fragment, and the session provider
  // only auto-consumes a ticket carrying this browser's nonce — a
  // ticket link minted in someone else's browser (login CSRF) is
  // refused unspent. See google-handoff.ts.
  const bind = newGoogleHandoffBind();
  writeLocal(GOOGLE_HANDOFF_BIND_KEY, googleHandoffBindRecord(bind, Date.now()));
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination
  window.location.assign(`${apiUrl}/v1/auth/google/start?returnTo=${encodeURIComponent(returnUrl)}${invite}${cohort}${semester}&bind=${encodeURIComponent(bind)}`);
}

export async function consumeGoogleLogin(ticket: string, bind?: string | null): Promise<CloudSession> {
  const session = await request<AuthResponse>("/v1/auth/google/consume", { method: "POST", body: JSON.stringify({ ticket, ...(bind ? { bind } : {}) }) });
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
 *
 * Account-conflict gate: applying (or clearing) the account's key is a
 * merge into local state, so while the keep-local / keep-cloud / merge
 * choice is still owed this waits — the session provider re-runs it
 * when the gate clears. Identity and gate are re-checked after the
 * fetch, so an account switch mid-flight cannot land the previous
 * account's key (or its removal) on this device.
 */
export async function syncGeminiKeyFromCloud(): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    const session = readCloudSession();
    if (!session?.token) return;
    if (syncBlockedByAccountConflict(readLocal("osler-last-cloud-user-id"), session.user.id)) return;
    const apiUrl = resolvedApiUrl();
    if (!apiUrl) return;
    const res = await fetch(`${apiUrl}${scopedPath("/v1/account/gemini-key")}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    if (!res.ok) return;
    const info = await res.json();
    const current = readCloudSession();
    if (!current || current.user.id !== session.user.id) return;
    if (syncBlockedByAccountConflict(readLocal("osler-last-cloud-user-id"), current.user.id)) return;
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
    // A merge-pull like any other: while the account-conflict check has
    // not cleared for this account, the remote settings must not fold
    // into local state the user has not chosen to merge yet. The
    // session provider re-runs this when the gate clears.
    if (syncBlockedByAccountConflict(readLocal("osler-last-cloud-user-id"), session.user.id)) return;
    const apiUrl = resolvedApiUrl();
    if (!apiUrl) return;
    await storage.ensureCacheHydrated();
    const remote = await request<Record<string, { records: Record<string, unknown>; updatedAt: number }>>(
      `/v1/sync?kinds=settings`,
      {},
      session.token,
    );
    // Re-check identity and gate after the fetch, before merging
    // (the Gemini pattern): the caller may have awaited a claim and
    // a ticket flush before invoking this, and an account switch in
    // that window — or during the fetch — must not fold the previous
    // account's settings into the new account's local state. The same
    // check is handed to the merge as mayProceed: mergeCloudSnapshot
    // awaits other sections before its settings loop writes the
    // unscoped keys, and that await is itself a switch window, so
    // the check runs again synchronously at the settings writes.
    const mayProceed = () =>
      capturedIdentityMayProceed({
        capturedUserId: session.user.id,
        currentUserId: readCloudSession()?.user.id ?? null,
        marker: readLocal("osler-last-cloud-user-id"),
      });
    if (!mayProceed()) return;
    if (remote.settings) {
      await storage.mergeCloudSnapshot(remote, { mayProceed });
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
  // Annotations export from an in-memory copy: a cold cache would push an
  // empty kind and (worse) baseline that emptiness as the server state.
  await annotationsStore.ready();
  // Read the cloud's authoritative per-kind timestamps so each push is
  // optimistic-concurrency checked against what the server actually has.
  let serverTimestamps: Record<string, number> = {};
  let serverCounts: Record<string, number> = {};
  let headOk = false;
  try {
    const head = await request<{ timestamps?: Record<string, number>; counts?: Record<string, number> }>("/v1/sync?head=true", {}, session.token);
    serverTimestamps = head.timestamps ?? {};
    serverCounts = head.counts ?? {};
    headOk = true;
  } catch {
    // Offline — push without OCC headers. The baselines then establish
    // nothing (the pre-push server state is unproven) and the next
    // reconcile pull baselines the exact remote records instead.
  }
  const activeKinds = SYNC_KINDS.filter(pullableKind);
  const headers: Record<string, string> = { "x-osler-realtime-conn": getRealtimeConnId() };
  const occByKind = new Map<string, number>();
  if (headOk) {
    for (const kind of activeKinds) {
      // A kind absent from HEAD (or at 0 with no records) is proven
      // empty; OCC 0 fences the race where another device creates it
      // before this push. A legacy row can hold records at token 0 —
      // that is not empty, and must not establish as if it were.
      const occ = serverTimestamps[kind] ?? 0;
      if (occ === 0 && (serverCounts[kind] ?? 0) > 0) continue;
      occByKind.set(kind, occ);
      headers[`x-sync-since-${kind}`] = String(occ);
    }
  }
  const payload = storage.exportSyncSnapshot(activeKinds);
  // A full push establishes the delta baselines from its acknowledgement
  // (per kind, ack rule included) so the loop can delta from here.
  await pushSnapshotAndBaseline(session, payload, headers, occByKind);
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
  // The wipe destroyed every baseline with the database; local state is
  // now exactly the remote snapshot, so establish baselines from it.
  // Regress is allowed: whatever token a sibling tab left behind, this
  // device's records are the ones just pulled.
  await refreshBaselinesFromPull(session, remote, {
    allowRegressKinds: new Set<string>(HEAVY_SYNC_KINDS),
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
  let serverCounts: Record<string, number> = {};
  let headOk = false;
  try {
    const head = await request<{
      timestamps?: Record<string, number>;
      counts?: Record<string, number>;
      quota?: { usedBytes: number; limitBytes: number };
    }>("/v1/sync?head=true", {}, session.token);
    serverTimestamps = head.timestamps ?? {};
    serverCounts = head.counts ?? {};
    headOk = true;
  } catch {
    // Offline — push without OCC; baselines establish nothing and the
    // next reconcile pull re-baselines from the exact remote records.
  }
  // 2. Pull every kind the server actually has. Filter through pullableKind
  // so config-disabled kinds stay disabled on this device.
  const pullable = SYNC_KINDS.filter(pullableKind);
  const pulledKinds = new Set<string>();
  if (pullable.length > 0) {
    try {
      const remote = await request<Record<string, { records: Record<string, unknown>; updatedAt: number }>>(
        `/v1/sync?kinds=${pullable.join(",")}`,
        {},
        session.token,
      );
      await storage.mergeCloudSnapshot(remote);
      // Pull-refresh: baselines become exactly the remote records, so
      // local-only/transformed records stay dirty for the push below and
      // pure pulled records are never re-pushed.
      await refreshBaselinesFromPull(session, remote);
      for (const kind of SYNC_KINDS) {
        if (remote[kind]) {
          serverTimestamps[kind] = remote[kind].updatedAt ?? 0;
          pulledKinds.add(kind);
        }
      }
    } catch {
      // Offline — push without a prior pull. The OCC headers will be missing
      // and the server uses last-writer-wins; this is the same behaviour the
      // regular sync loop has when it pushes without a prior pull.
    }
  }
  // 3. Push local with optimistic-concurrency headers. OCC is sent for
  // every kind HEAD or the pull actually proved (0 = proven empty);
  // a kind neither reached pushes unchecked and baselines nothing.
  const headers: Record<string, string> = { "x-osler-realtime-conn": getRealtimeConnId() };
  const occByKind = new Map<string, number>();
  for (const kind of SYNC_KINDS) {
    if (!headOk && !pulledKinds.has(kind)) continue;
    const occ = serverTimestamps[kind] ?? 0;
    // Token 0 with records is a legacy row, not a proven-empty kind —
    // unless the pull itself just showed those records (then the
    // baseline refreshed from them and OCC 0 matches it exactly).
    if (occ === 0 && (serverCounts[kind] ?? 0) > 0 && !pulledKinds.has(kind)) continue;
    occByKind.set(kind, occ);
    headers[`x-sync-since-${kind}`] = String(occ);
  }
  // Annotations are read from an in-memory copy; make sure it is warm before
  // exporting, or a device that never opened the dock would push an empty kind.
  await annotationsStore.ready();
  const payload = storage.exportSyncSnapshot(SYNC_KINDS.filter(pullableKind));
  await pushSnapshotAndBaseline(session, payload, headers, occByKind);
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

/* ── Delta-push baselines (heavy kinds; see sync-baseline.ts) ──────────
 *
 * The wiring rules, in one place:
 *  - a baseline is keyed by (account, instance, kind) and only ever
 *    established/advanced from a pull or an acknowledged push;
 *  - identity is re-verified at completion, so a push that lands after
 *    an account switch never baselines the wrong account;
 *  - records echoed in a push response (an older worker still sends
 *    them) are never read here — only the per-kind `updatedAt` ack and
 *    `errors` envelope count. */

type SyncPushResponse = Record<string, { updatedAt?: unknown }> & {
  quota?: { usedBytes: number; limitBytes: number };
  errors?: Record<string, string>;
};

async function baselineIdentity(session: CloudSession): Promise<BaselineIdentity | null> {
  if (!session?.user?.id) return null;
  const config = await cloudConfig();
  if (!config?.apiUrl) return null;
  return { accountId: session.user.id, apiUrl: config.apiUrl.replace(/\/$/, "") };
}

/** True when the stored session is still the identity a baseline belongs
 *  to, on the same instance. Checked at push/pull completion: an
 *  in-flight account switch must not let the old identity's results
 *  baseline the new account (or vice versa). */
async function baselineIdentityStillCurrent(identity: BaselineIdentity): Promise<boolean> {
  const current = readCloudSession();
  if (!current || current.user.id !== identity.accountId) return false;
  const now = await baselineIdentity(current);
  return now?.apiUrl === identity.apiUrl;
}

async function loadBaselines(
  identity: BaselineIdentity,
  kinds: readonly HeavySyncKind[],
): Promise<Map<HeavySyncKind, SyncBaseline | null>> {
  const out = new Map<HeavySyncKind, SyncBaseline | null>();
  await Promise.all(
    kinds.map(async (kind) => {
      out.set(kind, (await loadBaseline(identity, kind)).baseline);
    }),
  );
  return out;
}

/** Refresh baselines from a pull response: entries become exactly the
 *  remote records received for each heavy kind present. Kinds absent
 *  from the response (an older worker omitting an empty kind) keep
 *  whatever baseline they had — absence proves nothing. The save
 *  result needs no handling here: a refused write keeps the proven
 *  baseline in session memory (sync-baseline.ts), so the reconcile
 *  scan still proves the pulled kind clean instead of looping. */
async function refreshBaselinesFromPull(
  session: CloudSession,
  remote: Record<string, { records?: Record<string, unknown>; updatedAt?: number }>,
  opts?: { allowRegressKinds?: Set<string> },
): Promise<void> {
  const identity = await baselineIdentity(session);
  if (!identity) return;
  for (const kind of HEAVY_SYNC_KINDS) {
    if (!pullableKind(kind)) continue;
    const entry = remote[kind];
    if (!entry || !entry.records || typeof entry.records !== "object" || Array.isArray(entry.records)) {
      continue;
    }
    // Per kind, not once before the loop: each save awaits, and a
    // switch mid-loop must not leave the previous account's record
    // hashes baselined on a device now signed in as someone else.
    if (!(await baselineIdentityStillCurrent(identity))) return;
    // Synchronous re-check immediately before the save:
    // baselineIdentityStillCurrent reads the session, then awaits the
    // cloud config, and a switch + baseline clear in that gap would
    // let saveBaseline capture the post-clear epoch and resurrect
    // this account's hashes. No await between here and saveBaseline
    // capturing its epoch, so the clear cannot interleave.
    if (readCloudSession()?.user.id !== identity.accountId) return;
    await saveBaseline(
      baselineFromPull(identity, kind, entry.records, entry.updatedAt ?? 0),
      { allowRegress: opts?.allowRegressKinds?.has(kind) === true },
    );
  }
}

interface HeavyAckOutcome {
  /** Every sent record is proven on the server, no reconcile pull is
   *  owed, and the baseline now says so. False keeps the kind dirty
   *  and forces a reconcile pull. */
  clean: boolean;
  /** The ack rule itself proved the sent records (before persistence):
   *  the only unclean reason left may be a baseline save failure,
   *  which the loop degrades after repeated storage errors. */
  ackClean: boolean;
  /** A reconcile pull is owed (ghost-partial, unknown server state,
   *  or a possibly-dropped record). Never degradable. */
  forcePull: boolean;
  /** The baseline write was refused by storage (not by a newer
   *  sibling baseline, and not by a mid-save clear). */
  saveFailed: boolean;
}

/** Advance baselines from a push response, per heavy kind carried.
 *  `modes`/`priors` describe what was actually sent and `serverKnown`
 *  which kinds' pre-push server state the OCC header proved; the ack
 *  rule in sync-baseline.ts decides what may be marked clean. */
async function advanceBaselinesFromPush(
  identity: BaselineIdentity | null,
  payload: Record<string, { records: Record<string, unknown> }>,
  modes: Map<HeavySyncKind, "full" | "delta">,
  priors: Map<HeavySyncKind, SyncBaseline | null>,
  response: SyncPushResponse,
  serverKnown: ReadonlySet<HeavySyncKind>,
): Promise<Map<HeavySyncKind, HeavyAckOutcome>> {
  const outcomes = new Map<HeavySyncKind, HeavyAckOutcome>();
  let identityOk = identity !== null;
  for (const [kind, mode] of modes) {
    // Per kind, not once before the loop: each save awaits, and a
    // switch mid-loop must not baseline the previous account's
    // hashes under the new sign-in (remaining kinds stay unclean
    // and owe a reconcile pull, as with a pre-loop switch).
    if (identityOk && identity && !(await baselineIdentityStillCurrent(identity))) {
      identityOk = false;
    }
    const sentRecords = payload[kind]?.records ?? {};
    if (!identity || !identityOk) {
      outcomes.set(kind, { clean: false, ackClean: false, forcePull: true, saveFailed: false });
      continue;
    }
    const result = advanceBaselineAfterPush({
      identity,
      kind,
      prior: priors.get(kind) ?? null,
      mode,
      sentRecords,
      ackUpdatedAt: response[kind]?.updatedAt,
      hasError: Boolean(response.errors?.[kind]),
      serverKnown: serverKnown.has(kind),
    });
    let clean = result.clean;
    let ackClean = result.clean;
    let forcePull = result.forcePull || !result.clean;
    let saveFailed = false;
    if (result.baseline) {
      // Synchronous re-check immediately before the save, as in
      // refreshBaselinesFromPull: baselineIdentityStillCurrent above
      // awaits the cloud config after reading the session, and a
      // switch + baseline clear in that gap would let saveBaseline
      // capture the post-clear epoch and resurrect this account's
      // hashes. No await between here and saveBaseline capturing
      // its epoch. A switch here leaves the kind unclean, owing a
      // reconcile pull, and stops baselining the remaining kinds.
      if (readCloudSession()?.user.id !== identity.accountId) {
        identityOk = false;
        clean = false;
        ackClean = false;
        forcePull = true;
      } else {
        const saved = await saveBaseline(result.baseline);
        if (saved === "refused-newer") {
          // A sibling tab holds a newer baseline; the sent records
          // landed, but this tab's view is behind — stay dirty and
          // reconcile against the newer state instead of claiming clean.
          clean = false;
        } else if (saved === "error") {
          clean = false;
          saveFailed = true;
        } else if (saved === "cleared") {
          clean = false;
        }
      }
    }
    outcomes.set(kind, {
      clean,
      ackClean,
      forcePull,
      saveFailed,
    });
  }
  return outcomes;
}

/** One-shot full push (conflict resolution): PUT the whole snapshot and
 *  establish baselines from the acknowledgement where the OCC header
 *  proved the pre-push server state (`occByKind`: the token sent per
 *  kind, 0 for a HEAD/pull-proven empty kind). A kind pushed unchecked
 *  (failed HEAD/pull) or past an unproven token establishes nothing —
 *  the sync loop's next reconcile pulls the exact remote records and
 *  baselines from them, so server records the push never carried can
 *  never hide behind a sent-subset baseline. */
async function pushSnapshotAndBaseline(
  session: CloudSession,
  payload: Record<string, { records: Record<string, unknown> }>,
  headers: Record<string, string>,
  occByKind: ReadonlyMap<string, number>,
): Promise<void> {
  const identity = await baselineIdentity(session);
  const heavyInPayload = HEAVY_SYNC_KINDS.filter((kind) => payload[kind]);
  const priors = identity
    ? await loadBaselines(identity, heavyInPayload)
    : new Map<HeavySyncKind, SyncBaseline | null>();
  const serverKnown = new Set<HeavySyncKind>();
  for (const kind of heavyInPayload) {
    const occ = occByKind.get(kind);
    const prior = priors.get(kind) ?? null;
    if (occ !== undefined && (prior ? occ === prior.serverUpdatedAt : occ === 0)) {
      serverKnown.add(kind);
    }
  }
  const response = await request<SyncPushResponse>("/v1/sync", {
    method: "PUT",
    headers,
    body: JSON.stringify(payload),
    timeoutMs: SYNC_PUSH_TIMEOUT_MS,
  }, session.token);
  await advanceBaselinesFromPush(
    identity,
    payload,
    new Map(heavyInPayload.map((kind) => [kind, "full" as const])),
    priors,
    response,
    serverKnown,
  );
}

export interface CloudAccount {
  user: CloudUser;
  providers: string[];
}

export async function getCloudAccount(session: CloudSession): Promise<CloudAccount> {
  return request<CloudAccount>("/v1/auth/me", { method: "GET" }, session.token);
}

/** Whether this session may open the admin panel through a scoped staff
 *  grant (batch_admin / cohort content_admin) rather than a staff role.
 *  The role on the local session cannot say so — a grant holder may carry
 *  the plain student role — and the Worker computes the capability from
 *  live grants, so the profile menu asks /v1/admin/me when it opens and
 *  only then: no request rides every page load for the students who will
 *  never see the entry, and a 403 (student, guest) simply keeps it hidden.
 *  Memoized per token for 30s, like fetchMyCohorts, so reopening the menu
 *  does not refetch while a fresh grant or revoke still lands quickly.
 *  This is an entrance affordance only; the admin route guard and every
 *  /v1/admin endpoint re-verify access on the server. */
const ADMIN_ACCESS_MEMO_MS = 30_000;
let adminAccessMemo: { token: string; at: number; value: boolean } | null = null;
let adminAccessInFlight: { token: string; promise: Promise<boolean> } | null = null;

export async function fetchAdminPanelAccess(): Promise<boolean> {
  const session = readCloudSession();
  if (!session?.token) return false;
  const token = session.token;
  if (adminAccessMemo?.token === token && Date.now() - adminAccessMemo.at < ADMIN_ACCESS_MEMO_MS) {
    return adminAccessMemo.value;
  }
  if (adminAccessInFlight?.token === token) return adminAccessInFlight.promise;
  const promise = (async (): Promise<boolean> => {
    let value = false;
    try {
      const identity = await request<{ capabilities?: { manageContent?: unknown } }>(
        "/v1/admin/me", { method: "GET" }, token,
      );
      value = identity.capabilities?.manageContent === true;
    } catch {
      value = false;
    } finally {
      if (adminAccessInFlight?.token === token) adminAccessInFlight = null;
    }
    adminAccessMemo = { token, at: Date.now(), value };
    return value;
  })();
  adminAccessInFlight = { token, promise };
  return promise;
}

export interface AccountUpdateResult extends CloudAccount {
  /** Present only when an address change was refused: the rest of the edit was
   *  saved, the address was not, and this says why. The account in the same
   *  body already shows the old address, so nothing has to be inferred. */
  addressChange?: { error: string; code?: string };
}

/**
 * This device's push endpoint, best-effort and time-boxed — a service
 * worker that never answers must not hold a sign-out open. Rides
 * along on the acts that sign other devices out (logout, password
 * change, address change, sign out all other devices) so the Worker
 * can delete the OTHER devices' subscription rows while keeping
 * this device's: a signed-out device must stop receiving the
 * account's notification titles, not just its session.
 */
async function currentPushEndpoint(): Promise<string | undefined> {
  try {
    const registration = await Promise.race([
      navigator.serviceWorker?.getRegistration(),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1500)),
    ]);
    return (await registration?.pushManager.getSubscription())?.endpoint;
  } catch {
    // No service worker, no subscription to name.
    return undefined;
  }
}

export async function updateCloudAccount(session: CloudSession, input: { displayName: string; email: string | null; currentPassword?: string; addressCode?: string }): Promise<AccountUpdateResult> {
  // `currentPassword` is only sent when the address changes on an account that
  // has a password: the Worker answers 401 without it, and an account without
  // one (Google/OTP sign-in) must not be asked for it at all.
  const pushEndpoint = await currentPushEndpoint();
  return request<AccountUpdateResult>("/v1/account", { method: "PATCH", body: JSON.stringify({ ...input, pushEndpoint }) }, session.token);
}

export async function changeCloudPassword(session: CloudSession, input: { currentPassword?: string; password: string; addressCode?: string }): Promise<CloudSession> {
  // The response carries a fresh pair that saveCloudSession persists
  // (session + rotated refresh token); every older credential —
  // this device's predecessor pair included — dies server-side. The
  // push endpoint names this device's subscription to keep while
  // the other devices' rows are deleted with their sessions.
  const pushEndpoint = await currentPushEndpoint();
  const next = await request<AuthResponse>("/v1/account/password", { method: "POST", body: JSON.stringify({ ...input, pushEndpoint }) }, session.token);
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
 *  their refresh tokens and push subscriptions die too, so they land
 *  on the login screen and stop receiving notifications). */
export async function revokeOtherCloudSessions(session: CloudSession): Promise<void> {
  const pushEndpoint = await currentPushEndpoint();
  await request("/v1/account/sessions/revoke-others", { method: "POST", body: JSON.stringify({ refreshToken: readRefreshToken(), pushEndpoint }) }, session.token);
}

export async function deleteCloudAccount(session: CloudSession, input: { password?: string; addressCode?: string }): Promise<void> {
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

export async function confirmEmailVerify(token: string, password?: string): Promise<{ ok: boolean; verified: boolean }> {
  // While the address is unverified and the account holds a password,
  // the server also asks for that password (401 verify_password_required):
  // the mailbox alone must not activate a password set before mailbox
  // proof. The login screen prompts and retries with it.
  return request<{ ok: boolean; verified: boolean }>("/v1/auth/verify/confirm", { method: "POST", body: JSON.stringify({ token, password }) });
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
  // This device's push endpoint rides along so the Worker deletes the
  // subscription row with the session: a shared device must not keep
  // showing the signed-out student's notifications. Best-effort and
  // time-boxed — a service worker that never answers must not hold
  // the revoke open. The browser subscription itself is left alone;
  // signing back in and re-enabling reassigns the same endpoint.
  // A stashed rotated subscription must not survive logout either:
  // reconcilePushSubscription would otherwise post it under whoever
  // signs in next on this shared device, without them opting in.
  void clearPushSubscriptionStash();
  const pushEndpoint = await currentPushEndpoint();
  try {
    await request("/v1/auth/logout", { method: "POST", body: JSON.stringify({ refreshToken, pushEndpoint }) }, session.token);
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
/** Peer percentages for one pack, memoised for a minute and coalesced
 *  in flight: reopening a pack (or a hub and a session asking together)
 *  used to re-ask the Worker for the same aggregate every time. The
 *  numbers are the same for every reader and move slowly; a failure is
 *  never cached, so the next open retries. */
const questionStatsCache = new Map<string, { at: number; stats: Record<string, QuestionChoiceStats> }>();
const questionStatsInFlight = new Map<string, Promise<Record<string, QuestionChoiceStats>>>();

export async function fetchQuestionStats(uid: string): Promise<Record<string, QuestionChoiceStats>> {
  const hit = questionStatsCache.get(uid);
  if (hit && Date.now() - hit.at < 60_000) return hit.stats;
  const pending = questionStatsInFlight.get(uid);
  if (pending) return pending;
  const load = fetchQuestionStatsUncached(uid)
    .then((stats) => {
      if (questionStatsCache.size > 64) questionStatsCache.clear();
      questionStatsCache.set(uid, { at: Date.now(), stats });
      return stats;
    })
    .finally(() => { questionStatsInFlight.delete(uid); });
  questionStatsInFlight.set(uid, load);
  return load;
}

async function fetchQuestionStatsUncached(uid: string): Promise<Record<string, QuestionChoiceStats>> {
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
  /** Exam-style exhibits (HTML tables, documents, media, iframes). */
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
}): Promise<{ id?: string; threadId?: string; accessToken?: string; ticketNo?: number }> {
  const session = readCloudSession();
  return request<{ id?: string; threadId?: string; accessToken?: string; ticketNo?: number }>("/v1/support/tickets", { method: "POST", body: JSON.stringify(input) }, session?.token);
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
    if (
      session?.token &&
      !syncBlockedByAccountConflict(readLocal("osler-last-cloud-user-id"), session.user.id)
    ) {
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
  let timerDueAt: number | null = null;
  let timerIsBackoff = false;
  // Set when a cycle must reconcile against the server's full kind-timestamp
  // list first (startup, Sync Now, offline→online, 401/409 recovery): run the
  // HEAD → pull → push sequence instead of the cheaper targeted pull / direct push.
  let forceReconcile = dirtyKinds.size > 0;
  // Heavy kinds that must pull before they may push again, whatever HEAD
  // says: a sent record the server may have dropped (older than the
  // baseline), a ghost-empty export, an unproven acknowledgement. The
  // pull refreshes the baseline from the server copy, which is the only
  // way the local record converges instead of re-sending forever.
  const forcePullKinds = new Set<SyncKind>();
  // Set by a cycle the account-conflict gate blocked, so `finally`
  // keeps retrying (the marker moves when the user chooses) even when
  // nothing is dirty and the cycle was pull-only.
  let conflictGateBlocked = false;
  // Heavy kinds HEAD or a pull proved empty on the server this session.
  // A first full push for one may send OCC 0, which is what makes its
  // establishment baseline provable; without the proof it would owe a
  // reconcile pull instead of baselining the sent subset.
  const serverProvenEmptyKinds = new Set<SyncKind>();
  // Consecutive baseline-save storage failures per heavy kind. After
  // repeated failures the loop degrades to full-push-and-clean for a
  // kind whose ack was proven, instead of pull/repush-looping forever
  // on a baseline IndexedDB will not persist.
  const baselineSaveFailures = new Map<HeavySyncKind, number>();

  const ingestQuota = (quota?: { usedBytes?: number; limitBytes?: number }) => {
    if (typeof quota?.usedBytes === "number" && typeof quota.limitBytes === "number") {
      syncQuota = { usedBytes: quota.usedBytes, limitBytes: quota.limitBytes };
      window.dispatchEvent(new CustomEvent("osler-cloud-sync-quota", { detail: syncQuota }));
    }
  };

  /** GET the given kinds (deduped, config-gated), merge them locally, and
   *  refresh the heavy kinds' baselines to exactly the remote records. */
  const pullKinds = async (
    kinds: SyncKind[],
    opts?: { allowRegressKinds?: Set<string> },
  ): Promise<void> => {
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
    await refreshBaselinesFromPull(currentSession, remote, opts);
    for (const kind of SYNC_KINDS) {
      if (remote[kind]) {
        serverUpdatedAt[kind] = remote[kind]?.updatedAt ?? 0;
        if ((remote[kind]?.updatedAt ?? 0) === 0 && Object.keys(remote[kind]?.records ?? {}).length === 0) {
          serverProvenEmptyKinds.add(kind);
        } else {
          serverProvenEmptyKinds.delete(kind);
        }
      }
    }
    for (const kind of pullable) forcePullKinds.delete(kind);
  };

  const runSync = async (pullOnly = false, pokeKinds?: SyncKind[], opts?: { flush?: boolean }) => {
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
      if (timer) { clearTimeout(timer); timer = null; timerDueAt = null; timerIsBackoff = false; }
      timer = setTimeout(() => void runSync(pullOnly, pokeKinds), SYNC_DEBOUNCE_MS);
      return;
    }
    const delayMs = syncDelayMs({ now: Date.now(), lastSyncAt, pokeKinds, flush: opts?.flush, dirtyKinds: pullOnly ? undefined : [...dirtyKinds] });
    if (delayMs > 0) {
      if (timer) { clearTimeout(timer); timer = null; timerDueAt = null; timerIsBackoff = false; }
      timer = setTimeout(() => void runSync(pullOnly, pokeKinds), delayMs);
      return;
    }
    syncing = true;
    dirtyKindsDuringSync.clear();
    notifySyncStatus("syncing");
    try {
      // Warm every cache the export reads BEFORE any hash or payload is
      // taken from it. Annotations live in their own in-memory copy: a
      // cold one exports empty, which used to push a ghost-empty kind
      // and would now baseline that emptiness as the server state. The
      // load also runs the annotation migrations, whose writes fire no
      // dirty event — the reconcile hash scan below is what catches them.
      await storage.ensureCacheHydrated();
      await annotationsStore.ready();

      if (sessionNeedsRefresh(currentSession)) {
        const refreshed = await restoreCloudSession(currentSession);
        if (refreshed) currentSession = refreshed;
      }

      // Account-conflict gate (account-conflict.ts): the marker names
      // the account local data was proven to belong to, and it only
      // moves when the conflict check clears or the user resolves.
      // While it names another account — or no account yet, for guest
      // data whose check has not cleared — BOTH directions block:
      // pushing would merge one student's records into another's
      // account before they choose, and a merge-pull would fold the
      // new account's records into local state they may keep or
      // abandon. The dialog's summaries use the HEAD counts endpoint,
      // which merges nothing. Dirty kinds stay dirty and the retry in
      // `finally` re-checks the marker.
      const syncBlockedByConflict = syncBlockedByAccountConflict(
        readLocal("osler-last-cloud-user-id"),
        currentSession.user.id,
      );
      conflictGateBlocked = syncBlockedByConflict;

      const identity = await baselineIdentity(currentSession);
      let reconciled = false;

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
      if (!syncBlockedByConflict && (forceReconcile || (pullOnly && poked.length === 0))) {
        const head = await request<{
          timestamps?: Record<string, number>;
          counts?: Record<string, number>;
          quota?: { usedBytes: number; limitBytes: number };
        }>("/v1/sync?head=true", {}, currentSession.token);

        ingestQuota(head.quota);

        const remoteTimestamps = head.timestamps || {};
        const remoteCounts = head.counts || {};
        for (const kind of SYNC_KINDS) {
          // Token 0 alone does not prove empty: a legacy row can hold
          // records at updated_at 0. Counts decide.
          if ((remoteTimestamps[kind] ?? 0) === 0 && (remoteCounts[kind] ?? 0) === 0) {
            serverProvenEmptyKinds.add(kind);
          } else {
            serverProvenEmptyKinds.delete(kind);
          }
        }
        // Heavy kinds compare HEAD against their persisted baseline
        // token, not just this tab's memory: after a reload the baseline
        // is the only record of what the server held, and a delta may
        // only go out when HEAD proves the server is still exactly there.
        // Any mismatch — newer (unseen writes), older (rollback or a new
        // instance), absent/zero against a live baseline — pulls first
        // and re-baselines from the remote records.
        const baselines = identity
          ? await loadBaselines(identity, HEAVY_SYNC_KINDS.filter(pullableKind))
          : new Map<HeavySyncKind, SyncBaseline | null>();
        const kindsToPull: SyncKind[] = [];
        const rollbackKinds = new Set<string>();
        for (const kind of SYNC_KINDS) {
          if (!pullableKind(kind)) continue;
          const remoteTime = remoteTimestamps[kind];
          if (isHeavySyncKind(kind) && baselines.get(kind)) {
            const baseline = baselines.get(kind)!;
            // An older worker may omit an empty kind from HEAD entirely;
            // against a proven-empty baseline that absence is the zero
            // token, not a reason to pull on every reconcile.
            const provenEmpty =
              baseline.serverUpdatedAt === 0 && Object.keys(baseline.entries).length === 0;
            if (
              (remoteTime === undefined && !provenEmpty) ||
              (remoteTime !== undefined && remoteTime !== baseline.serverUpdatedAt)
            ) {
              kindsToPull.push(kind);
              if (remoteTime !== undefined && remoteTime < baseline.serverUpdatedAt) {
                rollbackKinds.add(kind);
              }
            } else if (forcePullKinds.has(kind)) {
              kindsToPull.push(kind);
            }
            continue;
          }
          if (forcePullKinds.has(kind)) {
            kindsToPull.push(kind);
            continue;
          }
          const localServerTime = serverUpdatedAt[kind] ?? 0;
          if (
            (remoteTime ?? 0) > localServerTime ||
            // Legacy row: records at token 0 never outrank the local
            // token, but they still have to be pulled once.
            ((remoteTime ?? 0) === 0 && (remoteCounts[kind] ?? 0) > 0 && localServerTime === 0)
          ) {
            kindsToPull.push(kind);
          }
        }

        if (kindsToPull.length > 0) {
          await pullKinds(kindsToPull, { allowRegressKinds: rollbackKinds });
        }
        // Kinds HEAD proved current (or that the pull just refreshed)
        // take HEAD's token as their OCC baseline; a kind absent from
        // the pull response (older worker) still gets HEAD's word.
        for (const kind of SYNC_KINDS) {
          if (remoteTimestamps[kind] != null && !kindsToPull.includes(kind)) {
            serverUpdatedAt[kind] = remoteTimestamps[kind];
          } else if (remoteTimestamps[kind] != null && serverUpdatedAt[kind] === undefined) {
            serverUpdatedAt[kind] = remoteTimestamps[kind];
          }
        }
        forceReconcile = false;
        reconciled = true;
      } else if (!syncBlockedByConflict && poked.length > 0) {
        await pullKinds(poked);
        reconciled = true;
      } else if (!syncBlockedByConflict && forcePullKinds.size > 0) {
        // A plain push cycle that owes a reconcile pull (an unclean ack
        // last cycle) pulls those kinds before pushing anything.
        await pullKinds(Array.from(forcePullKinds));
        reconciled = true;
      }

      // 2. Reconcile hash scan. Dirty events are not the only source of
      // local change: annotation load migrations write without one, an
      // import or a conflict copy may land between cycles, and a first
      // sync has no baseline to delta against. Diffing every heavy kind
      // against its baseline here is what makes those records dirty —
      // and what proves a pulled kind clean without re-pushing it.
      if (reconciled && identity && !syncBlockedByConflict) {
        const heavyPullable = HEAVY_SYNC_KINDS.filter(pullableKind);
        let snapshot = storage.exportSyncSnapshot(heavyPullable);
        let baselines = await loadBaselines(identity, heavyPullable);
        const ghostEmpty = heavyPullable.filter(
          (kind) => planKindPush(snapshot[kind]?.records ?? {}, baselines.get(kind) ?? null).mode === "reconcile",
        );
        if (ghostEmpty.length > 0) {
          // Empty export, non-empty server: pull the truth back before
          // anything pushes or baselines the emptiness.
          await pullKinds(ghostEmpty);
          snapshot = storage.exportSyncSnapshot(heavyPullable);
          baselines = await loadBaselines(identity, heavyPullable);
        }
        for (const kind of heavyPullable) {
          const records = snapshot[kind]?.records ?? {};
          const plan = planKindPush(records, baselines.get(kind) ?? null);
          if (plan.mode === "delta" || plan.mode === "reconcile") {
            dirtyKinds.add(kind);
          } else if (plan.mode === "full") {
            // No usable baseline: local records have never been proven
            // on this server, so the kind owes a full push. An empty
            // kind with nothing local and no baseline owes nothing.
            if (Object.keys(records).length > 0) dirtyKinds.add(kind);
          }
          // "clean" needs no dirty flag; a stale one is cleared by the
          // push planner's empty-delta path below.
        }
      }

      const kindsToPush = new Set(dirtyKinds);

      // 3. Selective Push — direct PUT with per-kind optimistic concurrency
      // headers (the HEAD the old flow ran first was only metadata).
      // Heavy kinds carry only their delta against the persisted baseline
      // (full when no baseline can prove the server state); every other
      // kind pushes exactly as before.
      let cycleIncomplete = false;
      if (syncBlockedByConflict) {
        // See the conflict gate above: nothing pushes or pull-merges
        // until the account choice is made. Dirty kinds stay dirty;
        // the retry in `finally` re-checks the marker.
        cycleIncomplete = true;
        notifySyncStatus("offline");
      } else if (kindsToPush.size > 0) {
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
            cycleIncomplete = true;
            if (nowMs - lastQuarantineNotify > QUARANTINE_RETRY_DELAY_MS) {
              lastQuarantineNotify = nowMs;
              window.dispatchEvent(new CustomEvent("osler-cloud-sync-error", { detail: { error: "Sync push refused: some data was rejected by the server" } }));
            }
            notifySyncStatus("offline");
          } else {
            // Tracker records push per-record: once the server has a baseline,
            // carry only the locally-dirtied records instead of the whole kind
            // doc. Records re-edited between take and clear re-enter the dirty
            // set (see tracker.takeDirty/clearDirty), so nothing is lost.
            // (Tracker stays on this mechanism rather than the hash baseline:
            // the delta allowlist is the five heavy kinds, and tracker merge
            // normalizes records, which would make hash diffs false-dirty.)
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
            const exportPushable = () =>
              storage.exportSyncSnapshot(
                pushableKinds,
                trackerTake && serverUpdatedAt.tracker > 0 ? { trackerIds: Object.keys(trackerTake) } : undefined,
              );
            let fullSnapshot = exportPushable();
            const heavyPushable = pushableKinds.filter(isHeavySyncKind);
            let baselines = identity
              ? await loadBaselines(identity, heavyPushable)
              : new Map<HeavySyncKind, SyncBaseline | null>();

            // Ghost-empty guard at the push seam (the scan covers
            // reconcile cycles; a plain push cycle can meet it too): an
            // empty export against a non-empty baseline pulls first and
            // re-plans, never pushes or baselines the emptiness.
            if (identity) {
              const ghostEmpty = heavyPushable.filter(
                (kind) =>
                  planKindPush(fullSnapshot[kind]?.records ?? {}, baselines.get(kind) ?? null).mode ===
                  "reconcile",
              );
              if (ghostEmpty.length > 0) {
                await pullKinds(ghostEmpty);
                fullSnapshot = exportPushable();
                baselines = await loadBaselines(identity, heavyPushable);
              }
            }

            const payload: Record<string, { records: Record<string, unknown> }> = {};
            const headers: Record<string, string> = {};
            const modes = new Map<HeavySyncKind, "full" | "delta">();
            const serverKnownKinds = new Set<HeavySyncKind>();
            let reconcileOwed = false;
            for (const kind of pushableKinds) {
              const records = fullSnapshot[kind]?.records ?? {};
              if (isHeavySyncKind(kind) && identity) {
                const baseline = baselines.get(kind) ?? null;
                const plan = planKindPush(records, baseline);
                if (plan.mode === "clean") {
                  // Empty delta against a valid baseline is proven
                  // synced: omit the kind and clear its dirty flag
                  // without a request. Distinct from ghost state, which
                  // plans full/reconcile above and never lands here.
                  dirtyKinds.delete(kind);
                  if (baseline) serverUpdatedAt[kind] = baseline.serverUpdatedAt;
                  continue;
                }
                if (plan.mode === "reconcile") {
                  // Still empty after the pull: keep dirty and owe a
                  // reconcile rather than baselining emptiness.
                  forcePullKinds.add(kind);
                  reconcileOwed = true;
                  continue;
                }
                payload[kind] = { records: plan.records };
                modes.set(kind, plan.mode);
                // OCC sourced from the baseline on a delta (a post-reload
                // delta never goes out unchecked) and from the best known
                // server token on a full push. The pre-push server state
                // is KNOWN only when that OCC token is the baseline's own
                // (the server held exactly the baseline entries), or 0
                // against a HEAD/pull-proven empty kind; anything else
                // establishes no baseline and owes a reconcile pull. A
                // proven-empty baseline (token 0, no entries) counts as
                // proven empty when HEAD/pull just proved it again —
                // without that, its first real push established nothing
                // and owed a pointless reconcile round trip. A token-0
                // baseline WITH entries (a legacy row) does not: OCC 0
                // cannot fence another token-0 write, so it still pulls.
                const since =
                  plan.mode === "delta"
                    ? plan.since
                    : Math.max(serverUpdatedAt[kind] ?? 0, baseline?.serverUpdatedAt ?? 0);
                const provenEmpty =
                  since === 0 &&
                  serverProvenEmptyKinds.has(kind) &&
                  (!baseline ||
                    (baseline.serverUpdatedAt === 0 &&
                      Object.keys(baseline.entries).length === 0));
                if (since > 0 || provenEmpty) headers[`x-sync-since-${kind}`] = String(since);
                if (
                  plan.mode === "delta" ||
                  provenEmpty ||
                  (baseline !== null && since === baseline.serverUpdatedAt && since > 0)
                ) {
                  serverKnownKinds.add(kind);
                }
                continue;
              }
              payload[kind] = { records };
              if (serverUpdatedAt[kind] > 0) {
                headers[`x-sync-since-${kind}`] = String(serverUpdatedAt[kind]);
              }
            }
            // Lets the realtime hub skip this connection when poking (it just
            // pushed; it doesn't need to pull its own change back).
            headers["x-osler-realtime-conn"] = getRealtimeConnId();

            if (Object.keys(payload).length === 0) {
              // Every kind omitted: proven clean, or owing a reconcile
              // pull. No PUT either way.
              if (reconcileOwed) {
                cycleIncomplete = true;
                forceReconcile = true;
                lastSyncAt = Date.now();
                notifySyncStatus("error");
              } else {
                lastSyncAt = Date.now();
                notifySyncStatus("synced", lastSyncAt);
              }
            } else {
              attemptedPushKinds = Object.keys(payload) as SyncKind[];
              const pushedResult = await request<SyncPushResponse>("/v1/sync", {
                method: "PUT",
                headers,
                timeoutMs: SYNC_PUSH_TIMEOUT_MS,
                body: JSON.stringify(payload),
              }, currentSession.token);

              // Advance baselines from the acknowledgement before any
              // dirty flag moves: HTTP 200 is not acceptance (the merge
              // drops older records silently), so a heavy kind leaves
              // the dirty set only when the ack rule proves its sent
              // records are on the server. Records echoed by an older
              // worker in this response are ignored, never baselined.
              const heavyOutcomes = await advanceBaselinesFromPush(
                identity,
                payload,
                modes,
                baselines,
                pushedResult,
                serverKnownKinds,
              );

              let quarantined = false;
              let unproven = reconcileOwed;
              let forcePullOwed = false;
              for (const kind of Object.keys(payload) as SyncKind[]) {
                // Per-kind structural refusal rides the 200 envelope: keep the
                // kind dirty and quarantine it instead of marking it synced.
                if (pushedResult.errors?.[kind]) {
                  quarantineUntil[kind] = Date.now() + QUARANTINE_RETRY_DELAY_MS;
                  quarantined = true;
                  continue;
                }
                const ack = pushedResult[kind]?.updatedAt;
                // Ack 0 with records sent proves nothing was stored (a
                // real merge into an empty kind mints a token).
                const acked =
                  typeof ack === "number" &&
                  Number.isFinite(ack) &&
                  ack >= 0 &&
                  (ack > 0 || Object.keys(payload[kind]?.records ?? {}).length === 0);
                if (!acked) {
                  // No numeric ack (an older worker, a dropped kind):
                  // nothing is proven stored, so the kind stays dirty.
                  unproven = true;
                  if (isHeavySyncKind(kind)) {
                    forcePullKinds.add(kind);
                    forcePullOwed = true;
                  }
                  continue;
                }
                serverUpdatedAt[kind] = ack;
                if (ack > 0) serverProvenEmptyKinds.delete(kind);
                if (isHeavySyncKind(kind) && identity) {
                  const outcome = heavyOutcomes.get(kind);
                  let outcomeClean = outcome?.clean === true;
                  if (outcome?.saveFailed && outcome.ackClean && !outcome.forcePull) {
                    // The ack proved the records; only the baseline
                    // write failed. Once storage has refused repeatedly,
                    // degrade to full-push-and-clean: the kind leaves
                    // the dirty set and future edits full-push (or delta
                    // against the stale baseline), instead of an endless
                    // pull/repush loop on an unpersistable baseline. A
                    // forcePull outcome never degrades — server records
                    // may still be hiding from this device.
                    const failures = (baselineSaveFailures.get(kind) ?? 0) + 1;
                    baselineSaveFailures.set(kind, failures);
                    if (failures >= 2) outcomeClean = true;
                  } else if (outcomeClean) {
                    baselineSaveFailures.delete(kind);
                  }
                  if (outcomeClean) {
                    dirtyKinds.delete(kind);
                  } else {
                    // Sent records the server may have dropped: stay
                    // dirty and pull/reconcile before pushing again.
                    unproven = true;
                    forcePullKinds.add(kind);
                    forcePullOwed = true;
                  }
                } else {
                  dirtyKinds.delete(kind);
                }
              }
              // The tracker queue clears only when tracker itself was
              // carried, unrefused, and acknowledged — clearing it for a
              // quarantined tracker used to forget records that never
              // reached the server.
              const trackerAck = pushedResult.tracker?.updatedAt;
              if (
                trackerTake &&
                payload.tracker &&
                !pushedResult.errors?.tracker &&
                typeof trackerAck === "number" &&
                Number.isFinite(trackerAck) &&
                (trackerAck > 0 || Object.keys(payload.tracker.records).length === 0)
              ) {
                tracker.clearDirty(trackerTake);
              }
              ingestQuota(pushedResult.quota);
              // A refused or unproven kind means this cycle did not land
              // everything: the card must not say "synced" while that kind
              // sits only on this device. An owed reconcile pull runs
              // without the minimum-interval delay.
              cycleIncomplete = quarantined || unproven;
              lastSyncAt = forcePullOwed ? 0 : Date.now();
              if (forcePullOwed) forceReconcile = true;
              notifySyncStatus(
                cycleIncomplete ? "error" : "synced",
                cycleIncomplete ? undefined : lastSyncAt,
              );
            }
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
      // An incomplete cycle (quarantined, unproven, conflict-blocked)
      // keeps its backoff growing instead of resetting it every pass.
      if (!cycleIncomplete) retryCount = 0;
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
      if (
        !stopped &&
        navigator.onLine &&
        (pendingPokeKinds.length > 0 || dirtyKinds.size > 0 || conflictGateBlocked)
      ) {
        if (timer) { clearTimeout(timer); timer = null; timerDueAt = null; timerIsBackoff = false; }
        if (dirtyKinds.size > 0 || conflictGateBlocked) {
          const backoff = retryDelayOverrideMs > 0
            ? retryDelayOverrideMs
            : Math.min(RETRY_BASE_MS * 2 ** retryCount, RETRY_MAX_MS);
          retryDelayOverrideMs = 0;
          retryCount += 1;
          timerIsBackoff = true;
          timerDueAt = Date.now() + backoff;
          timer = setTimeout(
            () => { timer = null; timerDueAt = null; timerIsBackoff = false; void runSync(dirtyKinds.size === 0, pendingPokeKinds); },
            backoff,
          );
        } else {
          // Poke/pull-only cycle: honor a 429 hint here too, then clear it.
          // The override used to be consumed only by the dirty-push branch, so
          // a throttled poke-pull retried on a fixed 1s timer (re-hammering the
          // window the server asked it to leave) while the stale hint leaked
          // into a later unrelated push cycle.
          const backoff = retryDelayOverrideMs > 0 ? retryDelayOverrideMs : 1_000;
          retryDelayOverrideMs = 0;
          timerIsBackoff = true;
          timerDueAt = Date.now() + backoff;
          timer = setTimeout(() => { timer = null; timerDueAt = null; timerIsBackoff = false; void runSync(true, pendingPokeKinds); }, backoff);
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
    // Deadline, not debounce-reset: repeated settings events (epub
    // position every 1.5s) must not postpone the cycle forever.
    const dueAt = Date.now() + SYNC_DEBOUNCE_MS;
    if (timer && timerIsBackoff) return; // dirty events never cancel 429/quota backoff
    if (timer && timerDueAt !== null && timerDueAt <= dueAt) return;
    if (timer) { clearTimeout(timer); timer = null; timerDueAt = null; timerIsBackoff = false; }
    timerDueAt = dueAt;
    timer = setTimeout(() => { timer = null; timerDueAt = null; void runSync(); }, SYNC_DEBOUNCE_MS);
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
    // Leaving is a sync point: flush pending kinds now instead of
    // letting the aggregation interval hold them until the next visit.
    // Dirty kinds persist either way, so a flush the browser kills
    // mid-flight loses nothing the next cycle would not push.
    if (document.visibilityState === "hidden" && dirtyKinds.size > 0) {
      if (timer) { clearTimeout(timer); timer = null; timerDueAt = null; timerIsBackoff = false; }
      void runSync(false, undefined, { flush: true });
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
    if (timer) { clearTimeout(timer); timer = null; timerDueAt = null; timerIsBackoff = false; }
    void runSync();
  };

  stopSync = () => {
    stopped = true;
    persistDirtyKinds(dirtyKinds);
    if (timer) { clearTimeout(timer); timer = null; timerDueAt = null; timerIsBackoff = false; }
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

/* ── D1 question banks (student) ───────────────────────────────────────────
 *
 * The student side of a bank: which banks are open, the published questions in
 * one, and grading. Answer isolation is an exam rule only: a tutor-mode list
 * carries each question's key and explanation for instant feedback, an
 * exam-mode (or modeless) list never does. Either way the server grades and
 * records every submitted answer, returns the verdict, the source's
 * published pass rate (labelled as the source's) and this student's own
 * tally for the bank in hand. Per-bank stats are the product decision, so
 * no call here asks for a cross-bank figure.
 */

export interface D1Bank {
  id: string;
  slug: string;
  name: string;
  questions: number;
  /** False when the server could not count this bank's table. Not the same as 0 questions. */
  available: boolean;
  /** True when this bank needs a paid entitlement (already held, or it
   *  would not be listed at all). */
  paid?: boolean;
}

export interface D1Question {
  id: string;
  stem: string;
  options: string[];
  chapter: string | null;
  tags: string[];
  difficulty: string | null;
  multiple: boolean;
  minSelect?: number;
  maxSelect?: number;
  parentQId: string | null;
  questionType: number;
  itemIndex: number;
  /** Tutor mode only: the key and explanation ride with the question so
   *  feedback needs no grading round-trip. Absent — never null — in exam
   *  mode and when no mode was named. */
  correctAnswers?: number[];
  explanation?: string | null;
}

/** The Custom tab's topic tree for one bank: chapter is the topic, its
 *  tags are subtopics, counts are published questions. The empty-string
 *  topic is the uncategorized bucket. */
export interface D1BankTopics {
  bank: { id: string; name: string; slug: string };
  total: number;
  topics: { name: string; count: number; subtopics: { name: string; count: number }[] }[];
  difficulties: { name: string; count: number }[];
}

export interface D1AnswerResult {
  correct: boolean;
  correctAnswers: number[];
  explanation: string | null;
  /** The source bank's own published numbers, never this student's. */
  source: { passRate: number; sample: number | null } | null;
  /** This student's tally for this bank only. */
  bankStats: { answered: number; correct: number };
}

/**
 * Bank routes sit behind the scope seam like content: a session OR a guest
 * credential. A local-profile student has no session, so without minting and
 * presenting the guest credential every bank call came back 401
 * `no_identity` and the hub painted a permanent "Could not load the question
 * banks" banner over perfectly good packs. Same shape as fetchQuestionStats.
 */
async function requestBank<T>(path: string, init: RequestInit = {}): Promise<T> {
  const session = readCloudSession();
  if (session) return requestWithAuthRetry<T>(path, init);
  if (!guestCredentialHeaders()["x-osler-guest"]) await ensureGuestCredential();
  return request<T>(path, { ...init, headers: guestCredentialHeaders() });
}

export async function listD1Banks(): Promise<{ banks: D1Bank[] }> {
  return requestBank<{ banks: D1Bank[] }>("/v1/question-banks");
}

export async function listD1BankTopics(bankId: string): Promise<D1BankTopics> {
  return requestBank<D1BankTopics>(`/v1/question-banks/${encodeURIComponent(bankId)}/topics`);
}

export async function listD1Questions(
  bankId: string,
  opts: {
    page?: number;
    limit?: number;
    /** Topic (chapter) names; "" selects uncategorized. Empty = all. */
    chapters?: string[];
    /** Subtopic tags. Empty = all. */
    tags?: string[];
    difficulty?: string;
    order?: "sequential" | "random";
    /** "tutor" asks for the key with each question; "exam" (and omitting
     *  it) is the exam-safe payload with no answer fields at all. */
    mode?: "tutor" | "exam";
  } = {},
): Promise<{ bank: { id: string; name: string; slug: string }; questions: D1Question[]; mode: "tutor" | "exam"; total: number; page: number; limit: number }> {
  const params = new URLSearchParams();
  if (opts.page) params.set("page", String(opts.page));
  if (opts.limit) params.set("limit", String(opts.limit));
  for (const chapter of opts.chapters ?? []) params.append("chapter", chapter);
  for (const tag of opts.tags ?? []) params.append("tag", tag);
  if (opts.difficulty) params.set("difficulty", opts.difficulty);
  if (opts.order) params.set("order", opts.order);
  if (opts.mode) params.set("mode", opts.mode);
  const qs = params.toString();
  return requestBank(`/v1/question-banks/${encodeURIComponent(bankId)}/questions${qs ? `?${qs}` : ""}`);
}

export async function answerD1Question(bankId: string, questionId: string, chosen: number[]): Promise<D1AnswerResult> {
  return requestBank<D1AnswerResult>(`/v1/question-banks/${encodeURIComponent(bankId)}/answer`, {
    method: "POST",
    body: JSON.stringify({ questionId, chosen }),
  });
}

/** ── Web Push ──
 * The subscription lives in the browser (PushManager) and its endpoint
 * on the Worker; these are the only calls the settings UI makes. */
export interface AdminPushEvents {
  ticketCreated: boolean;
  ticketReply: boolean;
  userRegistered: boolean;
  userLogin: boolean;
  semesterRequest: boolean;
  questionFlagged: boolean;
}
export interface PushConfig {
  enabled: boolean;
  publicKey: string | null;
  subscriptions: number;
  preferences: { contentEnabled: boolean; reviewEnabled: boolean; reminderTime: string | null; timezone: string | null } | null;
  /** Per-event admin alerts; null for students. Content staff hold
   *  the question-flag alert even without a people queue. */
  adminEvents: AdminPushEvents | null;
  /** Which toggles to offer: content-only staff get question flags
   *  only. Absent on an older Worker — offer everything. */
  adminEventKinds?: Array<keyof AdminPushEvents>;
}
export async function pushConfig(): Promise<PushConfig> {
  return requestWithAuthRetry<PushConfig>("/v1/push/config", { method: "GET" });
}
export async function pushSubscribe(subscription: PushSubscriptionJSON): Promise<void> {
  await requestWithAuthRetry("/v1/push/subscriptions", { method: "POST", body: JSON.stringify(subscription) });
}
export async function pushUnsubscribe(endpoint?: string): Promise<void> {
  await requestWithAuthRetry("/v1/push/subscriptions", { method: "DELETE", body: JSON.stringify({ endpoint }) });
}
export async function pushSavePreferences(prefs: {
  contentEnabled?: boolean;
  reviewEnabled?: boolean;
  reminderTime?: string | null;
  timezone?: string;
  language?: string;
  dueCount?: number;
}): Promise<void> {
  await requestWithAuthRetry("/v1/push/preferences", { method: "PUT", body: JSON.stringify(prefs) });
}
/** Cache the service worker stashes a rotated subscription in after
 *  `pushsubscriptionchange` (src/sw.ts — keep these in sync). The
 *  worker has no session token, so the app posts the stash. */
const PUSH_SUBSCRIPTION_STASH_CACHE = "osler-push-v1";
const PUSH_SUBSCRIPTION_STASH_KEY = "/__osler/push-subscription";

export async function clearPushSubscriptionStash(): Promise<void> {
  try {
    const cache = await caches.open(PUSH_SUBSCRIPTION_STASH_CACHE);
    await cache.delete(PUSH_SUBSCRIPTION_STASH_KEY);
  } catch {
    // No Cache Storage (or no stash): nothing to clear.
  }
}

/** Post a subscription the service worker stashed after
 *  `pushsubscriptionchange`, so a rotated endpoint replaces the dead
 *  row instead of silently ending this device's notifications.
 *  No-op (one local cache read) when there is no stash or no signed-in
 *  session; the stash survives until it can be posted under a session
 *  or is cleared at logout / when notifications are turned off. */
export async function reconcilePushSubscription(): Promise<void> {
  if (typeof caches === "undefined" || !readCloudSession()) return;
  try {
    const cache = await caches.open(PUSH_SUBSCRIPTION_STASH_CACHE);
    const stashed = await cache.match(PUSH_SUBSCRIPTION_STASH_KEY);
    if (!stashed) return;
    const subscription = (await stashed.json()) as PushSubscriptionJSON;
    if (!subscription?.endpoint) {
      await cache.delete(PUSH_SUBSCRIPTION_STASH_KEY);
      return;
    }
    await pushSubscribe(subscription);
    await cache.delete(PUSH_SUBSCRIPTION_STASH_KEY);
  } catch {
    // Offline or a Worker error: keep the stash for the next open.
  }
}

export async function pushSaveAdminPreferences(toggles: Partial<AdminPushEvents>): Promise<AdminPushEvents> {
  const result = await requestWithAuthRetry<{ ok: boolean; adminEvents: AdminPushEvents }>("/v1/push/admin-preferences", {
    method: "PUT",
    body: JSON.stringify(toggles),
  });
  return result.adminEvents;
}
export async function pushTest(): Promise<{ ok: boolean; sent: number }> {
  return requestWithAuthRetry("/v1/push/test", { method: "POST" });
}

/** Authenticated JSON door for feature modules (plugins/Anki). Feature code
 * must not fetch the Worker directly; it goes through here so scope, auth
 * retry and error shape stay in one place. */
export async function cloudApiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  return requestWithAuthRetry<T>(path, init);
}

async function cloudBlobOnce(path: string, init: RequestInit, token?: string): Promise<Blob> {
  const config = await cloudConfig();
  if (!config) throw new CloudApiError(503, "Cloud accounts are unavailable");
  // Same deadline discipline as request(): a stalled .apkg/media download
  // must become an error, not a spinner forever. 60s: batches carry media.
  const blobResponse = await fetch(`${config.apiUrl.replace(/\/$/, "")}${scopedPath(path)}`, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(60_000),
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  });
  if (!blobResponse.ok) {
    const body = await blobResponse.json().catch(() => null) as { error?: string; code?: string } | null;
    throw new CloudApiError(blobResponse.status, body?.error || "Cloud request failed", body?.code);
  }
  return blobResponse.blob();
}

/** Authenticated binary door (.apkg downloads, reservation media). */
export async function cloudApiBlob(path: string, init: RequestInit = {}): Promise<Blob> {
  const session = readCloudSession();
  try {
    return await cloudBlobOnce(path, init, session?.token);
  } catch (error) {
    if (!(error instanceof CloudApiError) || error.status !== 401) throw error;
    const restored = await restoreCloudSession(session);
    if (!restored) throw error;
    return cloudBlobOnce(path, init, restored.token);
  }
}
