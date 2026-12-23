/**
 * The account-conflict gate: when may this device's local data sync
 * with the signed-in account?
 *
 * The device marker (`osler-last-cloud-user-id`) names the account the
 * local data was last proven to belong to. It is written ONLY when the
 * conflict check clears for an account — no conflict detected, or the
 * user resolved one — never merely because a session exists. Until
 * then the local data may be a guest's or another student's, and both
 * directions are unsafe: pushing merges it into the new account
 * before the user chooses, and a merge-pull folds the new account's
 * records into local state the user may then keep, abandon, or wipe.
 * The conflict dialog's summaries use the HEAD counts endpoint, which
 * merges nothing, so blocking merge-pulls costs the dialog nothing.
 */

export type AccountConflictGate =
  /** Marker names the signed-in account: sync may push and pull. */
  | "clear"
  /** No marker: guest data (or a fresh device) whose conflict check
   *  has not cleared for this account yet. */
  | "pending-check"
  /** Marker names a different account: the keep-local / keep-cloud /
   *  merge choice is still owed. */
  | "conflict";

export function accountConflictGate(
  marker: string | null,
  currentUserId: string,
): AccountConflictGate {
  if (marker === currentUserId) return "clear";
  if (marker === null) return "pending-check";
  return "conflict";
}

/** True while pushes AND merge-pulls must both stay blocked. */
export function syncBlockedByAccountConflict(
  marker: string | null,
  currentUserId: string,
): boolean {
  return accountConflictGate(marker, currentUserId) !== "clear";
}

/**
 * Mid-flight re-check for work captured under one identity: it may
 * proceed only while that same identity is still signed in AND the
 * gate is still clear for it. A gate check at the start is not
 * enough — an account switch (or a guest signing in, or a sign-out)
 * during an awaited fetch/delivery would otherwise let the rest of
 * the work land under whoever is signed in now: tickets attaching to
 * the new account, receipts written into its scope, a settings
 * snapshot merging into its local state. Guests (`null`) have no
 * gate, but a guest capture still aborts once someone signs in.
 */
export function capturedIdentityMayProceed(input: {
  capturedUserId: string | null;
  currentUserId: string | null;
  marker: string | null;
}): boolean {
  if (input.capturedUserId !== input.currentUserId) return false;
  if (input.currentUserId === null) return true;
  return !syncBlockedByAccountConflict(input.marker, input.currentUserId);
}

/** How long the session provider waits before re-running a conflict
 *  check that could not settle (remote summary unreachable, local
 *  summary failed, marker write refused). The gate stays closed
 *  meanwhile, so the retry is what keeps a transient failure from
 *  wedging sync until the next sign-in. */
export const CONFLICT_CHECK_RETRY_MS = 30_000;

export type ConflictCheckStep =
  /** Both sides hold data: surface the keep-local / keep-cloud /
   *  merge prompt. The marker is not written. */
  | "prompt"
  /** No conflict and the marker now names this account: the gate is
   *  open and held-back work may run. */
  | "cleared"
  /** No conflict, but the marker write was refused (quota, blocked
   *  storage): the gate is still closed, so the check must run again
   *  instead of treating the account as cleared. */
  | "retry-check";

/**
 * Settle one conflict check. `writeMarker` is invoked only on the
 * no-conflict path, and its result decides: a refused write is a
 * retry, never a clearance — clearing on a marker that never landed
 * left the dialog gone, the gate closed, and nothing scheduled to
 * re-open it.
 */
export function settleConflictCheck(input: {
  conflict: boolean;
  writeMarker: () => boolean;
}): ConflictCheckStep {
  if (input.conflict) return "prompt";
  return input.writeMarker() ? "cleared" : "retry-check";
}

export type ConflictResolutionStep =
  /** The user's choice was applied and the marker landed: dismiss
   *  the prompt and run the held-back work. */
  | "cleared"
  /** The choice was applied but the marker write was refused: keep
   *  the prompt up so the user can retry the (idempotent) choice,
   *  instead of dismissing into a gate that will never open. */
  | "keep-prompt";

/** Settle a resolved conflict: only a landed marker clears it. */
export function settleConflictResolution(
  writeMarker: () => boolean,
): ConflictResolutionStep {
  return writeMarker() ? "cleared" : "keep-prompt";
}

/** The marker write behind a resolution was refused by storage. The
 *  dialog maps this to its localized storage message; the prompt
 *  stays up (see `settleConflictResolution`). */
export class AccountMarkerWriteError extends Error {
  constructor() {
    super("account marker write refused");
    this.name = "AccountMarkerWriteError";
  }
}
