/**
 * Transactional "keep cloud's data" swap.
 *
 * The old flow was wipe -> merge. A quota error or a bad record part-way
 * through the merge left the device with a partly empty, partly merged store
 * and no way back. This keeps the same end state on success, and on any
 * failure puts the original local data back before surfacing the error.
 *
 * Steps: validate the snapshot (nothing touched yet), capture a backup of the
 * local synced kinds, wipe, merge; if wipe or merge throws, wipe again and
 * restore the backup, then throw CloudSwapError.
 */
export type Snapshot = Record<string, { records?: Record<string, unknown> } | undefined>;

export interface CloudSwapPorts {
  capture(): Snapshot;
  wipe(): Promise<void>;
  merge(snapshot: Snapshot): Promise<void>;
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

export async function swapLocalWithCloud(snapshot: unknown, ports: CloudSwapPorts): Promise<void> {
  validateSnapshot(snapshot);
  const backup = ports.capture();
  try {
    await ports.wipe();
    await ports.merge(snapshot);
  } catch (err) {
    try {
      await ports.wipe();
      await ports.merge(backup);
    } catch (restoreErr) {
      throw new CloudSwapError(
        "Switching to the cloud data failed and this device's original data could not be fully restored. Sign in again or re-sync to recover.",
        false,
        restoreErr,
      );
    }
    throw new CloudSwapError(
      "Switching to the cloud data failed. Your data on this device was left as it was.",
      true,
      err,
    );
  }
}
