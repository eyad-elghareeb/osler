/**
 * Cloud session persistence: the per-tab access bearer, the device-wide
 * refresh token, and the cross-tab change channel. Split out of `cloud.ts`
 * verbatim so the storage rules (what is written where, what is stripped
 * before writing, what a corrupted entry must do) sit in one readable place
 * instead of in the middle of the sync engine. `cloud.ts` re-exports every
 * name here, so callers keep importing from `@/lib/osler/cloud`.
 */
import { setActiveAccountScope } from "@/lib/osler/storage";
import { setSessionBearerReader } from "../guest-credential";
import type { AuthResponse, CloudSession } from "../cloud";

const SESSION_STORAGE_KEY = "osler-cloud-session-v1";
/** Kinds with unsynced local writes, mirrored so a reload resumes the queue. */
export const DIRTY_KINDS_STORAGE_KEY = "osler-dirty-sync-kinds";

export const REFRESH_AHEAD_MS = 6 * 60 * 60 * 1000;

/** True when the session is expired or close enough to expiry that a refresh
 *  should be attempted now (sliding rotation keeps active users signed in). */
export function sessionNeedsRefresh(session: CloudSession | null): boolean {
  if (!session) return false;
  return session.expiresAt - Date.now() < REFRESH_AHEAD_MS;
}

/** The opaque refresh token survives tab closes and browser restarts; access
 *  bearers remain per-tab in sessionStorage. */
const REFRESH_TOKEN_KEY = "osler-cloud-refresh-v1";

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
  try { session = parseCloudSession(sessionStorage.getItem(SESSION_STORAGE_KEY)); } catch {}
  if (!session && !readRefreshToken()) {
    try {
      const legacy = parseCloudSession(localStorage.getItem(SESSION_STORAGE_KEY));
      if (legacy && legacy.expiresAt > Date.now()) {
        sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(legacy));
        session = legacy;
      }
    } catch {}
  }
  try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch {}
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
 * Save the access bearer in this tab's `sessionStorage`. The opaque refresh
 * token remains shared in `localStorage` so another tab or browser restart
 * can mint a fresh per-tab session.
 *
 * NOTE: There is no longer an httpOnly cookie issued by a Next.js server
 * route — the static export has no server. Route gating is enforced purely
 * client-side by `RouteGuard` (see `src/components/osler/route-guard.tsx`).
 */
export function saveCloudSession(session: CloudSession | AuthResponse, opts?: { silent?: boolean }): void {
  if (typeof window === "undefined") return;
  const { refreshToken, refreshExpiresAt, ...pure } = session as AuthResponse;
  try { sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(pure)); } catch {}
  try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch {}
  // A fresh refresh token supersedes the stored one (rotation). When the
  // response carries none (plain access-token rotation), the stored token
  // stays untouched — it is still the device's valid re-auth path.
  if (typeof refreshToken === "string" && refreshToken.length >= 32) {
    try {
      localStorage.setItem(REFRESH_TOKEN_KEY, JSON.stringify({ token: refreshToken, expiresAt: refreshExpiresAt ?? 0 }));
    } catch {}
  } else if (typeof refreshExpiresAt === "number") {
    try {
      const stored = JSON.parse(localStorage.getItem(REFRESH_TOKEN_KEY) ?? "null");
      if (typeof stored?.token === "string") {
        localStorage.setItem(REFRESH_TOKEN_KEY, JSON.stringify({ token: stored.token, expiresAt: refreshExpiresAt }));
      }
    } catch {}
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

/** The device's long-lived refresh token, if one was ever minted here. */
export function readRefreshToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(REFRESH_TOKEN_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw);
    if (typeof value?.token !== "string" || value.token.length < 32) return null;
    if (typeof value.expiresAt === "number" && value.expiresAt <= Date.now()) return null;
    return value.token;
  } catch {
    return null;
  }
}

export function clearCloudSession(opts?: { notify?: "logout" | "expired" | "none" }): void {
  if (typeof window === "undefined") return;
  try { sessionStorage.removeItem(SESSION_STORAGE_KEY); } catch {}
  try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch {}
  try { localStorage.removeItem(REFRESH_TOKEN_KEY); } catch {}
  try { localStorage.removeItem(DIRTY_KINDS_STORAGE_KEY); } catch {}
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
