/**
 * Osler Wake Lock — wrapper around the Screen Wake Lock API.
 *
 * Docs: https://whatpwacando.today/wake-lock/
 * Spec: https://w3c.github.io/screen-wake-lock/
 *
 * Design notes:
 *  - The Screen Wake Lock API prevents the screen from dimming/sleeping.
 *    Osler requests a wake lock while the video player is open so a long
 *    lecture doesn't get cut off by the OS auto-locking the screen.
 *  - The lock is *automatically released* by the browser when the tab is
 *    backgrounded, the page is unloaded, or the document loses visibility.
 *    On visibility regained we re-acquire the lock (the caller passes a
 *    "still wanted" predicate).
 *  - Wake Lock requires `allow="wake-lock"` permission policy (the
 *    default is `self` for top-level docs, so this works out of the box).
 *  - iOS Safari 16.4+ supports it; older iOS Safari silently no-ops.
 *  - The lock object has a `released` boolean and a `release()` method.
 *    We wrap it so callers don't deal with the sentinel directly.
 */

export interface WakeLockHandle {
  release(): Promise<void>;
  /** Sentinel exposed for tests / debugging. */
  sentinel: any | null;
}

let activeSentinel: any | null = null;
let activePredicate: (() => boolean) | null = null;
let visibilityHandler: (() => void) | null = null;
/** Incremented by every NEW acquire and by explicit release. A request that
 *  was still in flight when the generation changed must discard its lock. */
let acquireGeneration = 0;
let reacquireInFlight = false;
const stateListeners = new Set<(active: boolean) => void>();
const pendingRetries = new Set<() => void>();

function notifyState(): void {
  const active = isWakeLockActive();
  stateListeners.forEach((fn) => fn(active));
}

/** Live wake-lock state for surfaces like Settings → Native Features. */
export function subscribeWakeLockState(fn: (active: boolean) => void): () => void {
  stateListeners.add(fn);
  fn(isWakeLockActive());
  return () => { stateListeners.delete(fn); };
}

export function isWakeLockSupported(): boolean {
  if (typeof navigator === "undefined") return false;
  return typeof (navigator as any).wakeLock?.request === "function";
}

/**
 * Acquire a screen wake lock. The lock is automatically released when
 * the document becomes hidden, and re-acquired when it becomes visible
 * again — but only if `predicate()` still returns true at that time.
 *
 * @param predicate Called on visibility regained to decide whether to
 *                  re-acquire. Returning false releases the lock
 *                  permanently.
 */
export async function acquireWakeLock(
  predicate: () => boolean = () => true,
): Promise<WakeLockHandle | null> {
  if (!isWakeLockSupported()) return null;
  if (typeof document === "undefined") return null;
  const gen = ++acquireGeneration;
  // Wake locks cannot be acquired while the document is hidden — wait for
  // visibility change if needed.
  if (document.visibilityState === "hidden") {
    // Drop any previous lock/handler first: its stale predicate would run on
    // the same visibility event and could release the new request before it
    // ever starts.
    await releaseWakeLockInternal();
    if (gen !== acquireGeneration) return null;
    // A lock cannot be requested while hidden. Remember the request and try
    // once when the tab becomes visible again — otherwise switching videos in
    // a background tab leaves the screen free to sleep for the rest of the
    // session.
    const retry = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", retry);
      pendingRetries.delete(retry);
      if (gen !== acquireGeneration || !predicate()) return;
      void acquireWakeLock(predicate).catch(() => {});
    };
    pendingRetries.add(retry);
    document.addEventListener("visibilitychange", retry);
    return null;
  }

  // Release any existing lock first, without bumping this acquire's generation.
  await releaseWakeLockInternal();
  if (gen !== acquireGeneration) return null;

  activePredicate = predicate;
  let sentinel: any;
  try {
    sentinel = await (navigator as any).wakeLock.request("screen");
  } catch (err: any) {
    if (err?.name === "NotAllowedError") return null;
    if (err?.name === "NotSupportedError") return null;
    // Re-throw unexpected errors so the caller can surface them.
    throw err;
  }
  // The player closed (or another acquire started) while the browser was
  // granting the request — release OUR sentinel, never the current one.
  if (gen !== acquireGeneration) {
    try { await sentinel?.release?.(); } catch { /* noop */ }
    return null;
  }
  activeSentinel = sentinel;
  notifyState();

  // Wire up visibility handling — re-acquire when visible again.
  if (!visibilityHandler) {
    visibilityHandler = async () => {
      const gen = acquireGeneration;
      if (document.visibilityState !== "visible") return;
      if (!activePredicate || !activePredicate()) {
        await releaseWakeLock();
        return;
      }
      // The sentinel may have been auto-released by the browser — try to
      // re-acquire a new one, with the same generation guard as the main path.
      if (!activeSentinel || activeSentinel.released) {
        // Two rapid hide/show transitions would otherwise both start a
        // request with the same generation and orphan one of the sentinels.
        if (reacquireInFlight) return;
        reacquireInFlight = true;
        let sentinel: any;
        try {
          sentinel = await (navigator as any).wakeLock.request("screen");
        } catch {
          return; /* best effort */
        } finally {
          reacquireInFlight = false;
        }
        if (gen !== acquireGeneration || !activePredicate) {
          try { await sentinel?.release?.(); } catch { /* noop */ }
          return;
        }
        activeSentinel = sentinel;
        notifyState();
      }
    };
    document.addEventListener("visibilitychange", visibilityHandler);
  }

  return {
    release: () => releaseWakeLock(),
    sentinel: activeSentinel,
  };
}

async function releaseWakeLockInternal(): Promise<void> {
  if (activeSentinel && typeof activeSentinel.release === "function") {
    try {
      await activeSentinel.release();
    } catch { /* noop */ }
  }
  activeSentinel = null;
  activePredicate = null;
  notifyState();
  for (const retry of pendingRetries) {
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", retry);
  }
  pendingRetries.clear();
  if (visibilityHandler && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", visibilityHandler);
    visibilityHandler = null;
  }
}

/** Explicit release invalidates any acquire still waiting on the browser. */
export async function releaseWakeLock(): Promise<void> {
  acquireGeneration++;
  await releaseWakeLockInternal();
}

/** Whether a wake lock is currently held. */
export function isWakeLockActive(): boolean {
  return !!activeSentinel && !activeSentinel.released;
}
