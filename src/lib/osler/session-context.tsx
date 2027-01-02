"use client";

import { readLocal, writeLocal, removeLocal, readSession, writeSession, removeSession } from "@/lib/osler/local";
import * as React from "react";
import { useRouter } from "next/navigation";
import {
  CLOUD_SYNC_PREF_EVENT,
  CloudApiError,
  consumeGoogleLogin,
  fetchRemoteDataSummary,
  getCloudSyncEnabled,
  mergeNow,
  notifySyncStatus,
  pullAllFromCloud,
  pullSettingsFromCloud,
  pushAllToCloud,
  readCloudSession,
  readStoredCloudSession,
  readRefreshToken,
  restoreCloudSession,
  SESSION_EXPIRED_FLAG,
  sessionNeedsRefresh,
  startCloudSync,
  syncCloudNow,
  syncGeminiKeyFromCloud,
  logoutCloudAccount,
  clearCloudSession,
  subscribeSessionChanges,
  type CloudSession,
} from "@/lib/osler/cloud";
import { bootCanRevive } from "@/lib/osler/cloud/boot-restore";
import { cloudAuthTicketFromHash } from "@/lib/osler/deep-link";
import {
  GOOGLE_HANDOFF_BIND_KEY,
  cloudAuthBindFromHash,
  googleHandoffBindMatches,
} from "@/lib/osler/google-handoff";
import { flushPendingTickets } from "@/lib/osler/support";
import { maybeReportGuestPresence } from "@/lib/osler/guest-presence";
import { getConfig, isConfigCached, loadBootConfig, loadConfig } from "@/lib/osler/config";
import { hasConflict, claimGuestScopedSettings, setActiveAccountScope, storage, type DataSummary } from "@/lib/osler/storage";
import {
  AccountMarkerWriteError,
  CONFLICT_CHECK_RETRY_MS,
  settleConflictCheck,
  settleConflictResolution,
} from "@/lib/osler/account-conflict";

interface SessionContextType {
  username: string | null;
  cloudSession: CloudSession | null;
  loading: boolean;
  login: (name: string, session?: CloudSession | null) => void;
  logout: () => void;
  /** Pending account-switch / guest-upgrade conflict. Null when no conflict
   *  was detected or the user already resolved one. The dialog listens for
   *  this and renders the three-way choice. */
  pendingConflict: PendingConflict | null;
  resolveConflict: (resolution: ConflictResolution) => Promise<void>;
  /** True until the conflict-detection pass for the current cloudSession has
   *  completed (either set a conflict OR cleared it as "no conflict"). The
   *  /login redirect waits on this so a guest-upgrade prompt doesn't get
   *  lost to navigation. */
  conflictCheckPending: boolean;
  /** True while a conflict resolution is in flight (push or pull). Stays
   *  true until the network call resolves, so the /login redirect doesn't
   *  fire mid-push and leave the device in a half-applied state. */
  conflictResolving: boolean;
}

/** Snapshot of the local vs remote data shapes at the moment the conflict
 *  was detected — the dialog uses this to render per-kind counts. */
export interface PendingConflict {
  cloudSession: CloudSession;
  local: DataSummary;
  remote: DataSummary;
}

/** What the user chose in the conflict prompt. */
export type ConflictResolution = "keep-local" | "keep-cloud" | "merge";

const LOCAL_ACCOUNT_KEY = "osler-last-cloud-user-id";

const OslerSessionContext = React.createContext<SessionContextType | null>(null);

const LOCAL_SESSION_KEY = "osler-local-session";

/**
 * OslerSessionProvider — pure client-side session state.
 *
 * ARCHITECTURE (static-export mode):
 *   - No httpOnly cookie. No server-side middleware. No /api/auth/session
 *     route. The static export has no server runtime at all.
 *   - CloudSession (bearer token + user) is stored in `sessionStorage`
 *     (per-tab fast path) AND mirrored to `localStorage` so the account
 *     survives new tabs and browser restarts.
 *   - Cross-tab logout is broadcast via BroadcastChannel (see cloud.ts).
 *   - Route gating is enforced client-side by `RouteGuard` which redirects
 *     unauthenticated users to /login.
 *
 * Restore flow on mount:
 *   1. If cloud is enabled and there's a valid CloudSession, restore it
 *      (sessionStorage first, then the localStorage mirror). Cloud sync
 *      itself is opt-in — it only starts if the user enabled it (see the
 *      sync effect below).
 *   2. If the persisted session is expired, silently re-authenticate via
 *      `restoreCloudSession()` (short-lived rotation, then the year-long
 *      refresh token). Only a truly dead credential falls through to the
 *      login screen — and only with SESSION_EXPIRED_FLAG set so the login
 *      screen explains why.
 *   A proactive refresh loop keeps the token alive while the app is open, so
 *   in practice the login screen is seen again only after an explicit sign-out,
 *   a password change, or "sign out all devices".
 *   3. Otherwise check for a local-mode guest session (sessionStorage, then
 *      localStorage mirror).
 *   4. Nothing usable → RouteGuard redirects to /login. There is deliberately
 *      NO "logged in by name only" half-state: a user is either fully
 *      authenticated (cloud or local) or on the login screen.
 */
/**
 * Whether a stored cloud session may paint the first frame. The async
 * restore below is the authority on cloud availability; this only guards the
 * pre-paint fast path. Distrust solely when a cached config explicitly
 * disables cloud (plus no env URL) — cold boots with no cache yet trust the
 * stored session and let the restore correct any drift.
 */
function cloudPlausibleSync(): boolean {
  try {
    if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_CLOUD_API_URL) return true;
  } catch {
    // ignore — fall through to the config check
  }
  try {
    if (!isConfigCached()) return true;
    const cloud = getConfig().cloud as { enabled?: boolean; apiUrl?: string } | undefined;
    return !!(cloud?.enabled && cloud?.apiUrl);
  } catch {
    return true;
  }
}

export function OslerSessionProvider({ children }: { children: React.ReactNode }) {
  const [username, setUsername] = React.useState<string | null>(null);
  const [cloudSession, setCloudSession] = React.useState<CloudSession | null>(null);
  const [loading, setLoading] = React.useState<boolean>(true);
  const router = useRouter();

  /**
   * Pre-paint bootstrap from the persisted storage mirrors. First render
   * intentionally matches the prerender (signed out + loading) so hydration
   * never mismatches; this layout effect restores the stored session
   * synchronously before the browser paints, so a returning user sees the
   * app — not the boot splash — on the very first frame.
   *
   * Trust rules mirror the async restore below, just earlier:
   * `readCloudSession()` already rejects expired sessions, local guests need
   * no backend, and cloud sessions are gated on `cloudPlausibleSync()`. The
   * restore still runs afterwards (refresh-if-expiring, presence reporting)
   * and its identical values bail out of re-rendering.
   */
  React.useLayoutEffect(() => {
    let cloud: CloudSession | null = null;
    try {
      if (cloudPlausibleSync()) cloud = readCloudSession();
    } catch {
      cloud = null;
    }
    if (cloud) {
      setCloudSession(cloud);
      setUsername(cloud.user.displayName);
      setLoading(false);
      return;
    }
    const local = readSession(LOCAL_SESSION_KEY) ?? readLocal(LOCAL_SESSION_KEY);
    if (local) {
      setUsername(local);
      setLoading(false);
      void maybeReportGuestPresence(local);
      return;
    }
    // No usable session. An expired stored session, OR a refresh token on its
    // own, may still revive via the async restore — stay loading until it
    // resolves, unless cloud is explicitly off (then nothing can revive it).
    // The refresh-token-only case is the common one: the access session lives
    // in sessionStorage and dies with the tab, so every fresh open arrives
    // with just the token. Leaving it out dropped a returning user onto the
    // login screen for the length of the refresh round trip.
    let mayRevive = false;
    try {
      mayRevive = bootCanRevive({
        cloudPlausible: cloudPlausibleSync(),
        hasStoredSession: readStoredCloudSession() !== null,
        hasRefreshToken: readRefreshToken() !== null,
      });
    } catch {
      mayRevive = false;
    }
    if (!mayRevive) setLoading(false);
  }, []);

  // PDF font data is intentionally NOT warmed at boot: it is ~2.9 MB of TTF
  // files decoded to base64 on the main thread. The PDF module awaits
  // `loadPdfFonts()` immediately before every export (src/lib/osler/pdf/index.ts),
  // so removing this idle warm-up costs nothing except a little latency on
  // the first export while the files are fetched from the SW/browser cache.
  /**
   * Persist a local-mode username to sessionStorage (per-tab) + localStorage
   * (cross-tab mirror). Cloud sessions are handled by `saveCloudSession()` in
   * cloud.ts and are NOT re-persisted here.
   */
  const persistLocalUsername = React.useCallback((name: string | null) => {
    if (typeof window === "undefined") return;
    if (name) {
      writeSession(LOCAL_SESSION_KEY, name);
      writeLocal(LOCAL_SESSION_KEY, name);
    } else {
      removeSession(LOCAL_SESSION_KEY);
      removeLocal(LOCAL_SESSION_KEY);
    }
  }, []);

  // Restore session on mount.
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;

    void (async () => {
      let refreshFailed = false;
      try {
        // Read the static config only — never await the cross-origin Worker
        // overlay here. Warm the full overlay in the background instead.
        const bootConfig = await loadBootConfig();
        const isCloud = !!bootConfig.cloud.enabled;
        void loadConfig();

        // 1. Valid cloud session — sessionStorage fast path, then the
        //    localStorage mirror (so a new tab / browser restart keeps the
        //    account signed in instead of silently degrading to local mode).
        if (isCloud) {
          const cSession = readCloudSession();
          if (!cancelled && cSession) {
            // Trust the stored session for initial render. If it turns out
            // stale/revoked, the 401 path fires `osler-cloud-session-expired`;
            // when silent rotation also fails we clear the credentials and
            // sign out to /login with an explanatory flag.
            setCloudSession(cSession);
            setUsername(cSession.user.displayName);
            setLoading(false);
            return;
          }

          // 2. Expired/expiring session, or a new tab with only its refresh
          //    token — silently mint a fresh per-tab access session.
          //    Only a genuinely dead credential (revoked everywhere, password
          //    change, year-old abandoned token) falls through to /login — we
          //    never show a "logged in" shell without a usable token.
          const stored = readStoredCloudSession();
          if (!cancelled && (stored || readRefreshToken())) {
            // A wedged radio / captive portal can leave a rotation fetch
            // hanging forever. Bound boot restoration; a timeout is transient,
            // not an expired credential, so don't flag SESSION_EXPIRED_FLAG.
            let timer: ReturnType<typeof setTimeout> | undefined;
            const result = await Promise.race([
              restoreCloudSession(stored).then((s) => ({ timedOut: false, session: s })),
              new Promise<{ timedOut: true; session: null }>((resolve) => {
                timer = setTimeout(() => resolve({ timedOut: true, session: null }), 8000);
              }),
            ]);
            if (timer) clearTimeout(timer);
            if (result.timedOut) {
              if (!cancelled) setLoading(false);
              return;
            }
            const refreshed = result.session;
            if (!cancelled && refreshed) {
              setCloudSession(refreshed);
              setUsername(refreshed.user.displayName);
              setLoading(false);
              return;
            }
            refreshFailed = true;
          }
        }

        // 3. Local guest session (no cloud, or no valid cloud session on this
        //    device). sessionStorage fast path, then the localStorage mirror.
        const storedLocal = readSession(LOCAL_SESSION_KEY) ?? readLocal(LOCAL_SESSION_KEY);
        // A dead cloud session must not silently degrade to a guest name
        // left over from an older local login — that hides the expiry from
        // the user and stops cloud sync without explanation.
        if (!cancelled && storedLocal && !refreshFailed) {
          setUsername(storedLocal);
          setLoading(false);
          // Count the guest by name for admin statistics (throttled,
          // best-effort — never blocks the restore).
          void maybeReportGuestPresence(storedLocal);
          return;
        }

        // 4. No session at all — leave username null. RouteGuard will
        //    redirect to /login on protected routes. If a stored cloud
        //    session was present but couldn't be refreshed, flag it so the
        //    login screen can explain why (instead of a confusing drop to
        //    local mode).
        if (refreshFailed) {
          try {
            writeSession(SESSION_EXPIRED_FLAG, "1");
          } catch {
            // ignore
          }
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Handle Google Auth ticket flow (#cloudAuth=<ticket> — fragment, not query,
  // so the ticket never reaches server logs or the Referer header).
  //
  // Failure path: the consume runs AFTER the login screen mounted, so a bare
  // history.replaceState would never re-trigger its error display (Next's
  // useSearchParams doesn't update on replaceState). The
  // `osler-cloud-auth-error` event carries the failure to the mounted form
  // directly; the query param is still set for fresh loads / deep links.
  const consumedTicketRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const ticket = cloudAuthTicketFromHash(window.location.hash);
    if (ticket === undefined) return;
    if (ticket === null) {
      // Malformed percent-encoding: report it exactly like a burned
      // ticket instead of throwing out of this effect.
      try {
        const url = new URL(window.location.href);
        url.searchParams.set("cloudAuthError", "google");
        history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
      } catch {
        // ignore
      }
      try {
        window.dispatchEvent(new CustomEvent("osler-cloud-auth-error", { detail: "expired" }));
      } catch {
        // ignore
      }
      return;
    }
    // Guard against double-consume on remount — tickets are single-use, so a
    // second POST would 400 and overwrite a success with a phantom error.
    if (consumedTicketRef.current === ticket) return;
    consumedTicketRef.current = ticket;

    // Only auto-consume a ticket this browser asked for: starting the
    // flow stored a nonce (cloud.ts) and the callback echoes it in the
    // fragment. A ticket link minted in someone else's browser carries
    // their nonce or none — consuming it would sign this browser into
    // their account (login CSRF). Refuse unspent, with the same error
    // a burned ticket gets. The stored nonce is one-time either way.
    const bind = cloudAuthBindFromHash(window.location.hash);
    const bindOk = googleHandoffBindMatches(readLocal(GOOGLE_HANDOFF_BIND_KEY), bind, Date.now());
    removeLocal(GOOGLE_HANDOFF_BIND_KEY);
    if (!bindOk) {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set("cloudAuthError", "google");
        history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
      } catch {
        // ignore
      }
      try {
        window.dispatchEvent(new CustomEvent("osler-cloud-auth-error", { detail: "expired" }));
      } catch {
        // ignore
      }
      return;
    }

    let cancelled = false;
    void consumeGoogleLogin(ticket, bind)
      .then((session) => {
        if (cancelled) return;
        // Clear any stale guest identity on every cloud sign-in route,
        // including OAuth ticket consumption (this callback precedes login()).
        persistLocalUsername(null);
        setCloudSession(session);
        setUsername(session.user.displayName);
        // Clean up the URL.
        history.replaceState(null, "", window.location.pathname + window.location.search);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // Classify so the form can say something useful: a burned/expired
        // ticket (400) means "try again", a fetch TypeError means offline.
        // The query param stays the generic `google` for compat with fresh
        // loads; the event carries the specific kind to the live form.
        let kind = "google";
        if (error instanceof TypeError) kind = "offline";
        else if (error instanceof CloudApiError && error.status === 400) kind = "expired";
        try {
          const url = new URL(window.location.href);
          url.searchParams.set("cloudAuthError", "google");
          history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
        } catch {
          // ignore
        }
        try {
          window.dispatchEvent(new CustomEvent("osler-cloud-auth-error", { detail: kind }));
        } catch {
          // ignore
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // Keep notification and support caches in the active account namespace
  // before any component reads them during an account transition.
  React.useEffect(() => {
    setActiveAccountScope(cloudSession?.user.id ?? null);
    void (async () => {
      if (cloudSession?.user.id) await claimGuestScopedSettings(["support-ticket-receipts", "dashboard-layout-v1", "library-recent-v1"]);
      await flushPendingTickets();
    })();
  }, [cloudSession?.user.id]);

  // Cloud sync is enabled by default for signed-in users. The loop remains
  // event-driven and rate-limited; an explicit Settings opt-out is the only
  // way to stop it on a device.
  const [syncPref, setSyncPref] = React.useState<{ loaded: boolean; enabled: boolean }>({ loaded: false, enabled: true });
  React.useEffect(() => {
    let cancelled = false;
    void getCloudSyncEnabled().then((enabled) => {
      if (!cancelled) setSyncPref({ loaded: true, enabled });
    });
    const onPref = (e: Event) => setSyncPref({ loaded: true, enabled: (e as CustomEvent).detail?.enabled === true });
    window.addEventListener(CLOUD_SYNC_PREF_EVENT, onPref);
    return () => {
      cancelled = true;
      window.removeEventListener(CLOUD_SYNC_PREF_EVENT, onPref);
    };
  }, []);

  // Pull account-level settings on every authenticated session (restore or
  // fresh login) so an explicit sync opt-out follows the user across devices.
  React.useEffect(() => {
    if (!cloudSession?.token) return;
    void pullSettingsFromCloud(cloudSession);
  }, [cloudSession]);

  // The conflict gate (account-conflict.ts) blocks pushes and
  // merge-pulls until the marker names the signed-in account. When the
  // check clears or the user resolves, the work that was held back —
  // claiming guest-scoped settings, flushing queued support tickets,
  // the settings pull, the saved Gemini key, the sync loop — runs now
  // instead of waiting for the next session or edit.
  const onAccountConflictCleared = React.useCallback((session: CloudSession) => {
    void (async () => {
      await claimGuestScopedSettings(["support-ticket-receipts", "dashboard-layout-v1", "library-recent-v1"]);
      // A refused receipt write must not skip the rest of the chain:
      // the tickets stay queued and retry on the next flush.
      await flushPendingTickets().catch(() => {});
      await pullSettingsFromCloud(session);
      void syncGeminiKeyFromCloud();
      syncCloudNow();
    })();
  }, []);

  // Conflict detection: when a fresh cloud session is established on a device
  // that already has local data, fetch the cloud's per-kind counts + max
  // timestamps. If BOTH sides have non-trivial data, surface the prompt so
  // the user can choose keep-local / keep-cloud / merge instead of letting
  // monotonic merge silently corrupt one or the other.
  //
  // Skipped when the new cloud session belongs to the SAME user that was
  // signed in here previously (the device-local data legitimately belongs
  // to this account) — only "I signed out and signed into a different
  // account" or "I was a guest and now I'm a fresh account" trigger the
  // prompt.
  const [pendingConflict, setPendingConflict] = React.useState<PendingConflict | null>(null);
  const [conflictCheckPending, setConflictCheckPending] = React.useState(false);
  // Bumped to re-run the check when the remote summary was unreachable:
  // the sync gate stays blocked until the check clears, so an offline
  // sign-in must not wedge sync until the next session.
  const [conflictCheckNonce, setConflictCheckNonce] = React.useState(0);
  const [conflictResolving, setConflictResolving] = React.useState(false);
  // One shared retry for every way the check can fail to settle —
  // remote summary unreachable, local summary throwing, the stale-
  // session refetch failing, or the marker write being refused. The
  // gate stays closed until the marker lands, so each of those paths
  // must schedule this instead of returning into a silent deadlock:
  // dialog gone, marker unset, sync blocked with nothing to re-open
  // it. Deduped: a second failure while a retry is pending needs no
  // second timer, the pending one re-runs the whole check.
  const conflictRecheckTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleConflictRecheck = React.useCallback(() => {
    if (conflictRecheckTimer.current) return;
    conflictRecheckTimer.current = setTimeout(() => {
      conflictRecheckTimer.current = null;
      setConflictCheckNonce((n) => n + 1);
    }, CONFLICT_CHECK_RETRY_MS);
  }, []);
  React.useEffect(
    () => () => {
      if (conflictRecheckTimer.current) clearTimeout(conflictRecheckTimer.current);
    },
    [],
  );
  React.useEffect(() => {
    if (!cloudSession?.token) {
      setPendingConflict(null);
      setConflictCheckPending(false);
      return;
    }
    let cancelled = false;
    const lastUserId = (() => {
      return readLocal(LOCAL_ACCOUNT_KEY);
    })();
    const currentUserId = cloudSession.user.id;
    if (lastUserId === currentUserId) {
      // Same user as last time on this device — local data is theirs; no prompt.
      setConflictCheckPending(false);
      return;
    }
    setConflictCheckPending(true);
    void (async () => {
      try {
        // Wait for IndexedDB hydration BEFORE reading the local summary —
        // a fresh page load races the summary read against the hydration
        // pass, and reading zeroed cache would silently skip the prompt
        // for a guest who upgrades within the first few ms of page load.
        await storage.ensureCacheHydrated();
        if (cancelled) return;
        const local = await storage.getLocalDataSummary();
        const remote = await fetchRemoteDataSummary(cloudSession);
        if (cancelled) return;
        if (!remote) {
          // Remote unknown (offline / 5xx): don't prompt AND don't record the
          // last-user marker — recording it would suppress the check forever.
          // The gate stays blocked meanwhile; re-run the check shortly so
          // connectivity returning clears it without a reload.
          scheduleConflictRecheck();
          return;
        }
        // No conflict means either side is empty: remember this user as
        // the last one on this device so a subsequent sign-out + sign-in
        // of the SAME account doesn't re-trigger the check. A refused
        // marker write retries the check instead of clearing into a
        // gate that never opens.
        const step = settleConflictCheck({
          conflict: hasConflict(local, remote),
          writeMarker: () => writeLocal(LOCAL_ACCOUNT_KEY, currentUserId),
        });
        if (step === "prompt") {
          setPendingConflict({ cloudSession, local, remote });
        } else if (step === "cleared") {
          onAccountConflictCleared(cloudSession);
        } else {
          scheduleConflictRecheck();
        }
      } catch {
        // The local summary itself failed (hydration / IndexedDB):
        // same unsettled state as an unreachable remote — gate closed,
        // marker unset — so it gets the same scheduled re-check
        // instead of wedging sync until the next session.
        if (!cancelled) scheduleConflictRecheck();
      } finally {
        if (!cancelled) setConflictCheckPending(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cloudSession, onAccountConflictCleared, conflictCheckNonce, scheduleConflictRecheck]);

  const resolveConflict = React.useCallback(
    async (resolution: ConflictResolution) => {
      const current = pendingConflict;
      if (!current) return;
      // Guard against double-clicks — the dialog disables its buttons while
      // busy, but a stale event (or a programmatic call) could still get here.
      if (conflictResolving) return;
      // Guard against a stale snapshot: if the live session has been
      // refreshed or expired since detection, the captured token in
      // `current.cloudSession` may no longer work. The dialog's error UI
      // surfaces this case so the user can retry.
      const live = readCloudSession();
      if (!live) {
        // Signed out while the prompt was up — nothing left to resolve.
        setPendingConflict(null);
        return;
      }
      if (live.token !== current.cloudSession.token) {
        // Live session has moved on (token rotated or re-authed) — re-fetch
        // the remote summary so the dialog re-renders against the current
        // state instead of trying to push/pull with a dead token.
        setPendingConflict(null);
        setConflictCheckPending(true);
        void (async () => {
          try {
            await storage.ensureCacheHydrated();
            const local = await storage.getLocalDataSummary();
            const remote = await fetchRemoteDataSummary(live);
            if (!remote) {
              // Remote unknown — leave the marker unset and re-run the
              // check shortly; the dialog was already cleared above, so
              // without the retry nothing would ever re-surface it.
              scheduleConflictRecheck();
              return;
            }
            const step = settleConflictCheck({
              conflict: hasConflict(local, remote),
              writeMarker: () => writeLocal(LOCAL_ACCOUNT_KEY, live.user.id),
            });
            if (step === "prompt") {
              setPendingConflict({ cloudSession: live, local, remote });
            } else if (step === "cleared") {
              onAccountConflictCleared(live);
            } else {
              scheduleConflictRecheck();
            }
          } catch {
            // Stale-session refetch failed (e.g. 401 after revocation,
            // or the local summary threw) — the dialog is already gone
            // and the marker unset, so schedule the same re-check the
            // main check uses; it re-prompts if the conflict is real
            // and clears the gate if it is not.
            scheduleConflictRecheck();
          } finally {
            setConflictCheckPending(false);
          }
        })();
        return;
      }
      setConflictResolving(true);
      try {
        if (resolution === "keep-local") {
          await pushAllToCloud(current.cloudSession);
          notifySyncStatus("syncing");
        } else if (resolution === "keep-cloud") {
          await pullAllFromCloud(current.cloudSession);
        } else {
          // "merge" — actually merge (do the pull + push that the normal
          // sync loop would do, but do it RIGHT NOW even if cloud sync is
          // opt-in and disabled on this device). Without this the button
          // was a no-op and the user assumed their cloud data would land
          // on this device, which it wouldn't until they manually enabled
          // sync in Settings.
          await mergeNow(current.cloudSession);
        }
        // The choice landed, but only a landed marker opens the gate.
        // A refused write keeps the prompt up (the catch below
        // re-surfaces it) so the user can retry the idempotent choice,
        // instead of dismissing into a permanently closed gate whose
        // held-back work silently no-ops.
        if (
          settleConflictResolution(() =>
            writeLocal(LOCAL_ACCOUNT_KEY, current.cloudSession.user.id),
          ) === "keep-prompt"
        ) {
          notifySyncStatus("error");
          throw new AccountMarkerWriteError();
        }
        onAccountConflictCleared(current.cloudSession);
        // Only NOW is it safe to clear the conflict — the network call has
        // either succeeded or thrown, and the dialog has surfaced the error.
        setPendingConflict(null);
        // pushAll/pullAll/mergeNow run outside the sync loop so they never
        // emit a status themselves — close the "syncing" opened above (or
        // the loop's own) so the shell dot can't stick.
        notifySyncStatus("synced", Date.now());
      } catch (err) {
        // Re-surface the conflict so the user can retry — silent failure
        // here would leave the device in a half-applied state.
        setPendingConflict(current);
        throw err;
      } finally {
        setConflictResolving(false);
      }
    },
    [pendingConflict, conflictResolving, onAccountConflictCleared, scheduleConflictRecheck]
  );

  // Start cloud sync for every signed-in session unless the user explicitly
  // opted out. When sync is off, surface an explicit status so the shell's
  // sync dot never claims a phantom "synced" state.
  React.useEffect(() => {
    if (!cloudSession?.token || !syncPref.loaded) return;
    if (!syncPref.enabled) {
      notifySyncStatus("off");
      return;
    }
    return startCloudSync(cloudSession);
  }, [cloudSession, syncPref]);

  // Live mirror of the session for event handlers (which must not go stale
  // between renders).
  const cloudSessionRef = React.useRef<CloudSession | null>(null);
  cloudSessionRef.current = cloudSession;

  /**
   * Final sign-out to the login screen. Reached ONLY when the credential is
   * authoritatively dead everywhere (revoked on all devices, password
   * changed, year-old abandoned refresh token): every silent rotation path
   * was already exhausted, so the user must knowingly sign in again. The
   * login screen reads SESSION_EXPIRED_FLAG to explain why.
   */
  const signOutToLogin = React.useCallback(() => {
    try {
      writeSession(SESSION_EXPIRED_FLAG, "1");
    } catch {
      // ignore
    }
    setCloudSession(null);
    setUsername(null);
    setPendingConflict(null);
    setConflictResolving(false);
    persistLocalUsername(null);
    // Never strand a bearer link: a forced sign-out while sitting on /login
    // with ?reset= / ?verify= must keep the query, or the password-reset /
    // email-verify flow it authorizes is destroyed along with the session.
    // Otherwise land back where the user was kicked from: /login?next=<page>
    // so RouteGuard returns them after re-signing-in instead of dumping them
    // on the dashboard mid-study.
    const here = typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}`
      : "/login";
    router.push(here.startsWith("/login") ? here : `/login?next=${encodeURIComponent(here)}`);
  }, [router, persistLocalUsername]);

  // Cloud session expiration listener (fired by sync on 401, after it already
  // exhausted both rotation paths — the session is genuinely dead).
  React.useEffect(() => {
    window.addEventListener("osler-cloud-session-expired", signOutToLogin);
    return () => window.removeEventListener("osler-cloud-session-expired", signOutToLogin);
  }, [signOutToLogin]);

  // Proactive sliding refresh, independent of the sync loop: sync is opt-in
  // per device, so a user with sync off would otherwise let their token rot
  // until the 7-day TTL lapsed and wonder why they were signed out. This
  // re-authenticates silently whenever the session drifts within the refresh
  // window — short-lived rotation first, year-long refresh token second — on
  // a 15-minute cadence plus every foreground return / reconnect.
  // A failed refresh here is deliberately ignored (it fails identically
  // offline): the sync 401 path is the only authority that declares a
  // session dead, so a network blip can never sign anyone out.
  React.useEffect(() => {
    if (!cloudSession?.token) return;
    let cancelled = false;
    const maybeRefresh = () => {
      if (cancelled || !navigator.onLine) return;
      const stored = readStoredCloudSession() ?? cloudSessionRef.current;
      if (!sessionNeedsRefresh(stored)) return;
      void restoreCloudSession(stored);
    };
    const id = window.setInterval(maybeRefresh, 15 * 60 * 1000);
    const onVisible = () => {
      if (document.visibilityState === "visible") maybeRefresh();
    };
    const onOnline = () => maybeRefresh();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    // Also check immediately: a tab left open in the background for days
    // should rotate on return, not wait for the next tick.
    maybeRefresh();
    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [cloudSession?.token]);

  // Token-rotation listener (fired by `refreshCloudSession`). Keeps the
  // context's session in sync with the rotated credential so the app keeps
  // using the fresh token everywhere (profile, settings, analytics).
  React.useEffect(() => {
    const onRefreshed = (e: Event) => {
      const session = (e as CustomEvent).detail?.session as CloudSession | undefined;
      if (session?.token) {
        setCloudSession(session);
        setUsername(session.user.displayName);
      }
    };
    window.addEventListener("osler-cloud-session-refreshed", onRefreshed);
    return () => window.removeEventListener("osler-cloud-session-refreshed", onRefreshed);
  }, []);

  // Cross-tab session change listener (BroadcastChannel).
  // An explicit logout on another tab broadcasts `logout` and clears this
  // tab too. A mid-use expiry broadcasts `expired` instead: this tab first
  // attempts its own silent rotation (its per-tab sessionStorage copy may
  // still be usable even after the sibling gave up) and only signs out to
  // /login when that fails too. Local-guest-only tabs ignore it entirely.
  React.useEffect(() => {
    const unsub = subscribeSessionChanges((kind, name) => {
      if (kind === "logout") {
        // The originating tab cleared the shared mirror, but THIS tab still
        // holds a sessionStorage copy — without clearing it a reload would
        // resurrect a signed-in UI with a revoked token.
        clearCloudSession({ notify: "none" });
        persistLocalUsername(null);
        setCloudSession(null);
        setUsername(null);
      } else if (kind === "expired") {
        if (!cloudSessionRef.current) return;
        const stored = readStoredCloudSession();
        void restoreCloudSession(stored).then((restored) => {
          if (restored) {
            setCloudSession(restored);
            setUsername(restored.user.displayName);
          } else if (cloudSessionRef.current) {
            clearCloudSession({ notify: "none" });
            persistLocalUsername(null);
            signOutToLogin();
          }
        });
      } else if (kind === "login" && name) {
        // Another tab logged in. Its refresh token is shared, while its access
        // bearer stays in its own sessionStorage; mint a fresh bearer here.
        void restoreCloudSession(null).then((adopted) => {
          if (adopted && adopted.expiresAt > Date.now()) {
            setCloudSession(adopted);
            setUsername(adopted.user.displayName);
          } else {
            persistLocalUsername(null);
            setUsername(name);
          }
        });
      }
    });
    return unsub;
  }, [username, signOutToLogin]);

  /**
   * Login — pure client-side. No cookie roundtrip, no server dependency.
   *
   * For cloud sessions: `saveCloudSession()` was already called by
   * `loginCloudAccount` / `registerCloudAccount` / `consumeGoogleLogin`
   * BEFORE `login()` is invoked. We just update React state.
   *
   * For local-mode: persist the username to sessionStorage + localStorage.
   */
  const login = React.useCallback(
    (name: string, cSession?: CloudSession | null) => {
      const sessionToUse = cSession ?? readCloudSession();
      if (sessionToUse) {
        // A cloud session supersedes any previous guest identity — leaving
        // the local key behind resurrects it on a later failed cloud refresh.
        persistLocalUsername(null);
        setCloudSession(sessionToUse);
        setUsername(sessionToUse.user.displayName);
      } else {
        persistLocalUsername(name);
        setUsername(name);
        // Fresh guest login — report the display name for admin statistics.
        void maybeReportGuestPresence(name);
      }
    },
    [persistLocalUsername]
  );

  const logout = React.useCallback(() => {
    const currentSession = cloudSession;
    setUsername(null);
    setCloudSession(null);
    setPendingConflict(null);
    setConflictResolving(false);
    persistLocalUsername(null);
    // NOTE: do NOT clear `osler-last-cloud-user-id` here. The marker is
    // intentionally preserved device-local state across logout (and the
    // danger-zone reset, which keeps it in LOCALSTORAGE_PRESERVE) so the
    // same user signing back into the same account on this device is
    // recognised (no conflict prompt). A different account gets a
    // different user.id and the check fires anyway.
    void logoutCloudAccount(currentSession);
    router.push("/login");
  }, [cloudSession, router, persistLocalUsername]);

  return (
    <OslerSessionContext.Provider
      value={{
        username,
        cloudSession,
        loading,
        login,
        logout,
        pendingConflict,
        resolveConflict,
        conflictCheckPending,
        conflictResolving,
      }}
    >
      {children}
    </OslerSessionContext.Provider>
  );
}

export function useOslerSession(): SessionContextType {
  const context = React.useContext(OslerSessionContext);
  if (!context) {
    throw new Error("useOslerSession must be used within an OslerSessionProvider");
  }
  return context;
}
