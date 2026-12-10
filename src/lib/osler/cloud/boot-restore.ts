/**
 * Boot restore: can the credentials stored on this device still produce a
 * session?
 *
 * The static export has no server, so the first paint cannot know whether a
 * visitor is signed in. `OslerSessionProvider` answers that in two passes: a
 * synchronous one before paint (so a returning user never sees the boot
 * splash), and the async restore that actually mints a session. Between them
 * sits one decision: when the synchronous pass finds nothing usable, is it
 * still worth holding the splash while the async pass runs, or is this
 * genuinely a signed-out visitor who should be sent to the login form?
 *
 * Getting it wrong is visible and slow: the access session lives in
 * `sessionStorage`, so it dies with the tab, while the refresh token lives in
 * `localStorage` and survives. A fresh open therefore arrives with a refresh
 * token and NO stored session — the normal case for every returning user. If
 * this decision only looks for a stored session, it concludes "signed out",
 * the guard redirects to /login, and the login screen paints for the length of
 * a network round trip before the refresh lands and the app takes over.
 *
 * Kept as a pure function, and pinned by `scripts/test-boot-restore.mjs`,
 * because the failure is a flash rather than an error: nothing throws, the
 * page just shows the wrong screen first.
 */

export interface StoredCredentialState {
  /** Cloud is enabled (env or config), so a restore can produce a session. */
  cloudPlausible: boolean;
  /** A per-tab access session survived in `sessionStorage`. */
  hasStoredSession: boolean;
  /** This device holds a refresh token in `localStorage`. */
  hasRefreshToken: boolean;
}

/**
 * True when the async restore may still yield a session, so boot must keep
 * the splash up instead of treating the visitor as signed out.
 *
 * A refresh token counts on its own: it is exactly what a new tab or a
 * browser restart is left with, and it mints a fresh per-tab access session.
 */
export function bootCanRevive(state: StoredCredentialState): boolean {
  if (!state.cloudPlausible) return false;
  return state.hasStoredSession || state.hasRefreshToken;
}
