/**
 * Cloud session persistence: the per-tab access bearer, the device-wide
 * refresh token, and the cross-tab change channel. Split out of `cloud.ts`
 * verbatim so the storage rules (what is written where, what is stripped
 * before writing, what a corrupted entry must do) sit in one readable place
 * instead of in the middle of the sync engine. `cloud.ts` re-exports every
 * name here, so callers keep importing from `@/lib/osler/cloud`.
 */
import { readLocal, writeLocal, removeLocal, readSession, writeSession, removeSession } from "@/lib/osler/local";
import { setActiveAccountScope } from "@/lib/osler/storage";
import { setSessionBearerReader } from "../guest-credential";
import { clearRememberedScope } from "../scope-path";
import { clearAllBaselines } from "../sync-baseline";
import type { AuthResponse, CloudSession } from "../cloud";

const SESSION_STORAGE_KEY = "osler-cloud-session-v1";
/** Kinds with unsynced local writes, mirrored so a reload resumes the queue. */
export const DIRTY_KINDS_STORAGE_KEY = "osler-dirty-sync-kinds";

export const REFRESH_AHEAD_MS = 6 * 60 * 60 * 1000;

/**
 * Changes whenever the identity behind the stored session changes: a sign-out,
 * or a fresh sign-in (a silent rotation is neither - it is the same identity
 * continuing). A background rotation reads this before its request and checks
 * it again before writing, so a rotation that lands after the user has signed
 * out cannot restore the session it was rotating.
 *
 * Without it the clear does run and then something undoes it: `logout()` clears
 * the bearer synchronously, an in-flight `POST /v1/auth/refresh` resolves a
 * moment later, and `persistRotatedSession` writes a fresh session over the
 * top. The tab is signed out in React state and signed in in storage, which is
 * the state a reload restores - and the token the server was just told to
 * revoke keeps working on that device.
 */
let sessionEpoch = 0;

export function sessionEpochNow(): number {
  return sessionEpoch;
}

/** Refresh requests in flight, so a sign-out can abort them. */
const refreshAborts = new Set<AbortController>();

export function trackRefreshRequest(controller: AbortController): void {
  refreshAborts.add(controller);
}

export function releaseRefreshRequest(controller: AbortController): void {
  refreshAborts.delete(controller);
}

function abandonRefreshRequests(): void {
  for (const controller of refreshAborts) {
    try {
      controller.abort();
    } catch {
      // An already-aborted controller throws on some runtimes; nothing to do.
    }
  }
  refreshAborts.clear();
}

/** True when the session is expired or close enough to expiry that a refresh
 *  should be attempted now (sliding rotation keeps active users signed in). */
export function sessionNeedsRefresh(session: CloudSession | null): boolean {
  if (!session) return false;
  return session.expiresAt - Date.now() < REFRESH_AHEAD_MS;
}

/** The opaque refresh token survives tab closes and browser restarts; access
 *  bearers remain per-tab in sessionStorage.
 *
 *  It lives in `localStorage` by default. On a shared device — a lab or
 *  classroom iPad that the next student will pick up — the sign-in form can ask
 *  for it to live in `sessionStorage` instead, so it dies with the tab and the
 *  next person to open the app finds the sign-in screen rather than someone
 *  else's account. Rotation keeps whichever store the token is already in: a
 *  session-only sign-in must not quietly become a 30-day one on the first
 *  refresh. */
const REFRESH_TOKEN_KEY = "osler-cloud-refresh-v1";

type RefreshStore = "local" | "session";

/** The stored refresh token and where it lives, or null. A session-only token
 *  is found after the device-wide one, so an older device-wide sign-in is not
 *  shadowed by a newer session-only one in the same browser. */
function readRefreshRecord(): { token: string; expiresAt: number; store: RefreshStore } | null {
  for (const store of ["local", "session"] as const) {
    const raw = store === "local" ? readLocal(REFRESH_TOKEN_KEY) : readSession(REFRESH_TOKEN_KEY);
    if (!raw) continue;
    try {
      const value = JSON.parse(raw);
      if (typeof value?.token !== "string" || value.token.length < 32) continue;
      if (typeof value.expiresAt === "number" && value.expiresAt <= Date.now()) continue;
      return { token: value.token, expiresAt: typeof value.expiresAt === "number" ? value.expiresAt : 0, store };
    } catch {
      continue;
    }
  }
  return null;
}

/** Write the refresh token into exactly one store, clearing the other so a
 *  "this tab only" sign-in cannot leave a device-wide copy behind. */
function writeRefreshRecord(record: { token: string; expiresAt: number }, store: RefreshStore): void {
  const payload = JSON.stringify({ token: record.token, expiresAt: record.expiresAt });
  if (store === "session") {
    writeSession(REFRESH_TOKEN_KEY, payload);
    removeLocal(REFRESH_TOKEN_KEY);
  } else {
    writeLocal(REFRESH_TOKEN_KEY, payload);
    removeSession(REFRESH_TOKEN_KEY);
  }
}

/** Parse + shape-validate a persisted CloudSession JSON blob. A corrupted or
 *  tampered entry must not be trusted — callers use `session.token` to call
 *  Worker APIs and a bad value would send `Bearer undefined`. */
function parseCloudSession(raw: string | null): CloudSession | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    if (
      typeof value.token !== "string" || value.token.length === 0 || value.token.length > 2048 ||
      typeof value.expiresAt !== "number" ||
      !value.user || typeof value.user !== "object" ||
      typeof value.user.id !== "string" ||
      typeof value.user.username !== "string" ||
      typeof value.user.displayName !== "string" ||
      typeof value.user.role !== "string"
    ) {
      return null;
    }
    return value as CloudSession;
  } catch {
    return null;
  }
}

/** Read this tab's access session, migrating a legacy mirror only when it is
 * the sole credential. A refresh token takes the silent-rotation path below. */
export function readStoredCloudSession(): CloudSession | null {
  if (typeof window === "undefined") return null;
  let session: CloudSession | null = null;
  session = parseCloudSession(readSession(SESSION_STORAGE_KEY));
  if (!session && !readRefreshToken()) {
    try {
      const legacy = parseCloudSession(readLocal(SESSION_STORAGE_KEY));
      if (legacy && legacy.expiresAt > Date.now()) {
        writeSession(SESSION_STORAGE_KEY, JSON.stringify(legacy));
        session = legacy;
      }
    } catch {}
  }
  removeLocal(SESSION_STORAGE_KEY);
  return session;
}

export function readCloudSession(): CloudSession | null {
  const session = readStoredCloudSession();
  if (!session || session.expiresAt <= Date.now()) {
    setActiveAccountScope(null);
    return null;
  }
  setActiveAccountScope(session.user.id);
  return session;
}

/**
 * The signed-in account id for THIS tab, or null. The access session
 * lives in per-tab `sessionStorage` (see above) — reading the same key
 * from `localStorage` finds only a removed legacy mirror, so account
 * binding must go through here, never a raw storage read. Expired or
 * absent sessions read as signed out.
 */
export function currentCloudUserId(): string | null {
  return readCloudSession()?.user.id ?? null;
}

/**
 * Save the access bearer in this tab's `sessionStorage`. The opaque refresh
 * token remains shared in `localStorage` so another tab or browser restart
 * can mint a fresh per-tab session.
 *
 * NOTE: There is no longer an httpOnly cookie issued by a Next.js server
 * route — the static export has no server. Route gating is enforced purely
 * client-side by `RouteGuard` (see `src/components/osler/route-guard.tsx`).
 */
export function saveCloudSession(session: CloudSession | AuthResponse, opts?: { silent?: boolean; deviceWide?: boolean }): void {
  if (typeof window === "undefined") return;
  // A real sign-in is a new identity: anything still in flight for the previous
  // one must not be able to write over it. A silent save is a rotation of the
  // same identity and must not move the epoch, or its own write would be
  // dropped by the check it just passed.
  if (!opts?.silent) sessionEpoch += 1;
  // Signing in as a different account than the stored session: the delta
  // baselines on this device describe the previous account's server
  // state (and carry its record ids). They are keyed by account so they
  // could never delta the new account, but they do not outlive the
  // switch on a shared device. A silent rotation is the same identity
  // and keeps them; a re-login of the same account keeps them too.
  if (!opts?.silent) {
    const previous = readStoredCloudSession();
    if (previous && previous.user.id !== session.user.id) {
      void clearAllBaselines();
    }
  }
  const { refreshToken, refreshExpiresAt, ...pure } = session as AuthResponse;
  writeSession(SESSION_STORAGE_KEY, JSON.stringify(pure));
  removeLocal(SESSION_STORAGE_KEY);
  // Where the refresh token goes: the caller's choice on a fresh sign-in
  // ("don't keep me signed in on this device" → sessionStorage), and otherwise
  // wherever it already lives, so a rotation never changes its scope.
  const existing = readRefreshRecord();
  const store: RefreshStore = opts?.deviceWide === false ? "session" : opts?.deviceWide === true ? "local" : existing?.store ?? "local";
  // A fresh refresh token supersedes the stored one (rotation). When the
  // response carries none (plain access-token rotation), the stored token
  // stays untouched — it is still the device's valid re-auth path.
  if (typeof refreshToken === "string" && refreshToken.length >= 32) {
    writeRefreshRecord({ token: refreshToken, expiresAt: refreshExpiresAt ?? 0 }, store);
  } else if (typeof refreshExpiresAt === "number" && existing) {
    writeRefreshRecord({ token: existing.token, expiresAt: refreshExpiresAt }, existing.store);
  }
  // Silent saves (background token rotation) must not broadcast "login" to
  // sibling tabs every 15 minutes — the `osler-cloud-session-refreshed`
  // event already carries the fresh session to this tab's provider, and a
  // stray "login" could make a signed-out guest tab adopt another tab's
  // identity before it reads the shared mirror.
  setActiveAccountScope(session.user.id);
  if (opts?.silent) return;
  // Notify other tabs on the same origin that the session changed.
  // The storage event fires automatically for localStorage writes, but
  // sessionStorage writes don't fire it — so we dispatch a custom event
  // on the same window (intra-tab) and use BroadcastChannel for cross-tab.
  try {
    notifySessionChange("login", session.user.displayName);
  } catch {
    // BroadcastChannel might be unavailable in old browsers; ignore.
  }
}

/** The device's long-lived refresh token, if one was ever minted here — from
 *  either store, so a "this tab only" sign-in still rotates and signs out. */
export function readRefreshToken(): string | null {
  if (typeof window === "undefined") return null;
  return readRefreshRecord()?.token ?? null;
}

export function clearCloudSession(opts?: { notify?: "logout" | "expired" | "none" }): void {
  if (typeof window === "undefined") return;
  // Signing out moves the epoch and abandons anything in flight, so a rotation
  // that is mid-request either never writes or writes into a check that fails.
  sessionEpoch += 1;
  abandonRefreshRequests();
  removeSession(SESSION_STORAGE_KEY);
  removeLocal(SESSION_STORAGE_KEY);
  removeLocal(REFRESH_TOKEN_KEY);
  removeSession(REFRESH_TOKEN_KEY);
  removeLocal(DIRTY_KINDS_STORAGE_KEY);
  // Delta baselines carry the account's record ids; they go with the
  // session. The next sign-in re-establishes them from a pull or a full
  // push — the safe direction, never a delta against a stale claim.
  void clearAllBaselines();
  // The remembered cohort/semester selector was this account's; the
  // next reader on this tab starts from their own scope, not a refusal.
  clearRememberedScope();
  setActiveAccountScope(null);
  const kind = opts?.notify ?? "logout";
  if (kind === "none") return;
  try {
    notifySessionChange(kind, null);
  } catch {
    // ignore
  }
}

// ─── Cross-tab session notifications ─────────────────────────────────────────
//
// The static export has no server-side cookie to gate routes. Instead we use
// a BroadcastChannel so a logout on tab A immediately clears the UI on tab B.
// The OslerSessionProvider listens for these events and updates its state.

let bc: BroadcastChannel | null = null;
function getChannel(): BroadcastChannel | null {
  if (typeof window === "undefined") return null;
  if (bc) return bc;
  try {
    bc = new BroadcastChannel("osler-session");
    return bc;
  } catch {
    return null;
  }
}

type SessionChangeKind = "login" | "logout" | "expired";

function notifySessionChange(kind: SessionChangeKind, username: string | null): void {
  const ch = getChannel();
  if (!ch) return;
  ch.postMessage({ kind, username, at: Date.now() });
}

export function subscribeSessionChanges(cb: (kind: SessionChangeKind, username: string | null) => void): () => void {
  const ch = getChannel();
  if (!ch) return () => {};
  const handler = (e: MessageEvent) => {
    if (!e.data || typeof e.data !== "object") return;
    if (e.data.kind !== "login" && e.data.kind !== "logout" && e.data.kind !== "expired") return;
    cb(e.data.kind, e.data.username ?? null);
  };
  ch.addEventListener("message", handler);
  return () => ch.removeEventListener("message", handler);
}
// The content paths need this tab's bearer when the device holds no guest
// credential — a signed-in student whose credential mint failed. Registering
// here keeps guest-credential.ts free of the storage graph (see the hook's
// comment there).
setSessionBearerReader(() => {
  const session = readStoredCloudSession();
  if (!session || !session.token || session.expiresAt <= Date.now()) return null;
  return session.token;
});
// ─────────────────────────────────────────────────────────────────────────────
