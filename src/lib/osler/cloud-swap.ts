/**
 * Transactional "keep cloud's data" swap.
 *
 * The old flow was wipe -> merge. A quota error or a bad record part-way
 * through the merge left the device with a partly empty, partly merged store
 * and no way back. This keeps the same end state on success, and on any
 * failure puts the original local data back before surfacing the error.
 *
 * Steps: validate the snapshot (nothing touched yet), capture a backup of
 * everything `wipe` removes, wipe, merge; if wipe or merge throws, restore the
 * backup, then throw CloudSwapError.
 *
 * The backup must cover the *whole* of what `wipe` removes, not just the
 * synced kinds: the wipe clears the entire IndexedDB (active session included)
 * and every `osler-*` localStorage entry the wipe does not preserve, so a
 * synced-kinds-only backup would silently drop the active session and the
 * non-synced settings on rollback while the error claimed the data was intact.
 */
export type Snapshot = Record<string, { records?: Record<string, unknown> } | undefined>;

export interface CloudSwapPorts<Backup> {
  /** Deep copy of everything `wipe()` removes. Must not return live records. */
  capture(): Backup | Promise<Backup>;
  /** Clear local data (session mirror preserved by the storage layer). */
  wipe(): Promise<void>;
  /** Merge the cloud snapshot into the wiped device. */
  merge(snapshot: Snapshot): Promise<void>;
  /** Put a `capture()` backup back exactly. Runs after a wipe or merge failure. */
  restore(backup: Backup): Promise<void>;
}

export class CloudSwapError extends Error {
  readonly rolledBack: boolean;
  readonly cause: unknown;
  constructor(message: string, rolledBack: boolean, cause: unknown) {
    super(message);
    this.name = "CloudSwapError";
    this.rolledBack = rolledBack;
    this.cause = cause;
  }
}

/** Throws before anything is modified if the snapshot is not usable. */
export function validateSnapshot(snapshot: unknown): asserts snapshot is Snapshot {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new CloudSwapError("Cloud data was not in the expected format. Nothing on this device was changed.", true, null);
  }
  for (const [kind, doc] of Object.entries(snapshot as Record<string, unknown>)) {
    if (doc == null) continue;
    const records = (doc as { records?: unknown }).records;
    if (typeof doc !== "object" || (records != null && typeof records !== "object")) {
      throw new CloudSwapError(`Cloud data for "${kind}" was malformed. Nothing on this device was changed.`, true, null);
    }
  }
}

export async function swapLocalWithCloud<Backup>(snapshot: unknown, ports: CloudSwapPorts<Backup>): Promise<void> {
  validateSnapshot(snapshot);
  let backup: Backup;
  try {
    backup = await ports.capture();
  } catch (err) {
    // Nothing has been wiped yet, so the device is untouched.
    throw new CloudSwapError(
      "Switching to the cloud data failed before anything on this device was changed. Try again.",
      true,
      err,
    );
  }
  try {
    await ports.wipe();
    await ports.merge(snapshot);
  } catch (err) {
    try {
      await ports.restore(backup);
    } catch (restoreErr) {
      throw new CloudSwapError(
        "Switching to the cloud data failed and this device's original data could not be fully restored. Sign in again or re-sync to recover.",
        false,
        restoreErr,
      );
    }
    throw new CloudSwapError(
      "Switching to the cloud data failed. Everything that was on this device before the switch, including the active session and local-only settings, has been put back.",
      true,
      err,
    );
  }
}
