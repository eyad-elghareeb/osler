/**
 * Closing a user's live realtime sockets when a session or an account goes
 * away. Sits below the request handlers and the cron because both sign-out
 * paths and the deletion reconciler reach it.
 */
import type { Env } from "./env";

/** Close a user's live realtime sockets after a session or account is revoked.
 *
 *  The upgrade route checks the session row once, at connect time, and a socket
 *  that is already open never looks at D1 again. Without this call a revoked
 *  device — signed out, password reset, revoked by an admin, or belonging to a
 *  deleted account — kept its socket and kept receiving the account's pokes.
 *
 *  Best-effort by design: a slow or unreachable hub must never fail a logout or
 *  a password reset, so the promise is handed to waitUntil and its rejection is
 *  swallowed. `sessionId` closes that one session; `keepSessionId` closes every
 *  socket except it (sign out other devices); neither closes them all. */
async function closeSocketsFor(
  env: Env,
  userId: string,
  opts: { sessionId?: string | null; keepSessionId?: string | null } = {},
): Promise<void> {
  if (!env.USER_SYNC_HUB || !userId) return;
  try {
    const stub = env.USER_SYNC_HUB.getByName(userId);
    const closing = opts.sessionId
      ? stub.closeSession(opts.sessionId)
      : opts.keepSessionId
        ? stub.closeOthers(opts.keepSessionId)
        : stub.closeAll();
    await Promise.resolve(closing);
  } catch {
    // A hub that cannot be reached is not a reason to keep the session alive.
  }
}

/** Close a user's live realtime sockets after a session or account is revoked.
 *
 *  The upgrade route checks the session row once, at connect time, and a socket
 *  that is already open never looks at D1 again. Without this call a revoked
 *  device — signed out, password reset, revoked by an admin, or belonging to a
 *  deleted account — kept its socket and kept receiving the account's pokes.
 *
 *  Best-effort by design: a slow or unreachable hub must never fail a logout or
 *  a password reset, so the promise is handed to waitUntil and its rejection is
 *  swallowed. `sessionId` closes that one session; `keepSessionId` closes every
 *  socket except it (sign out other devices); neither closes them all. */
export function closeRealtimeSockets(
  env: Env,
  ctx: ExecutionContext,
  userId: string,
  opts: { sessionId?: string | null; keepSessionId?: string | null } = {},
): void {
  if (!env.USER_SYNC_HUB || !userId) return;
  ctx.waitUntil(closeSocketsFor(env, userId, opts));
}

/** Move a device's live sockets from a spent session to its replacement.
 *
 *  Rotation keeps the socket (same device, still signed in) but must not
 *  orphan it: keyed by the old session id, it survived the replacement
 *  session's logout and single-device revocation. Best-effort and awaited —
 *  the rotation paths have no request context, and one hub RPC beside the
 *  session writes they already make is the price of the socket staying
 *  revocable. A hub that cannot be reached never fails the rotation. */
export async function reassignRealtimeSocketsNow(
  env: Env,
  userId: string,
  fromSessionId: string | null | undefined,
  toSessionId: string | null | undefined,
  expiresAt?: number,
): Promise<void> {
  if (!env.USER_SYNC_HUB || !userId || !fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
  try {
    await env.USER_SYNC_HUB.getByName(userId).reassignSession(fromSessionId, toSessionId, expiresAt);
  } catch {
    // A hub that cannot be reached is not a reason to fail the rotation.
  }
}

/** The awaited form, for the paths that have no request context to hand a
 *  promise to (the deletion reconciler) and for the one place where the close
 *  belongs to the write that evicted the session (the session cap). */
export async function closeRealtimeSocketsNow(
  env: Env,
  userId: string,
  opts: { sessionId?: string | null; keepSessionId?: string | null } = {},
): Promise<void> {
  await closeSocketsFor(env, userId, opts);
}
