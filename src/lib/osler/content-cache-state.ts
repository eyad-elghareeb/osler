/**
 * Content-cache state machine and the download watchdog.
 *
 * The per-pack download talks to the service worker over `postMessage`, so the
 * page only learns how a download went if the worker lives long enough to
 * answer. iOS terminates a service worker under memory pressure, and a worker
 * killed mid-pack sends no `PRECACHE_RESULT` at all: the pack sat on
 * "downloading" with its button disabled until the page reloaded, so the
 * student saw a download that never finished and had no way to retry it.
 *
 * The watchdog closes that without ever claiming success. Silence marks the
 * attempt FAILED and re-enables the action; it never sets "cached". Bytes that
 * did land stay in the cache (the worker only evicts a superseded copy after a
 * successful fetch), and a versioned URL already held is skipped on the next
 * attempt, so a retry resumes rather than starting over. Any real progress
 * message re-arms the timer, so a slow but live download is never declared
 * failed, and a result that arrives after the watchdog fired wins: it is the
 * worker's own verdict and the page must take it.
 *
 * Both pieces are pure so the behaviour can be tested without a browser.
 */

export type DownloadState =
  | "unknown"       // haven't checked yet
  | "not-cached"    // checked, not in cache
  | "downloading"   // precache in flight
  | "cached"        // all URLs in cache
  | "partial"       // some URLs in cache
  | "error";        // last precache attempt failed

export interface PrecacheProgress {
  done: number;
  total: number;
}

export interface PrecacheResult {
  url: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface ContentCacheState {
  states: Record<string, DownloadState>;
  progress: Record<string, PrecacheProgress>;
}

export const EMPTY_CONTENT_CACHE_STATE: ContentCacheState = { states: {}, progress: {} };

/** How long a download may go silent before the page calls it failed. Generous
 *  on purpose: this fires on a dead worker, not on a slow connection. */
export const PRECACHE_SILENCE_MS = 60_000;

/**
 * Fold one service-worker message into the per-pack state.
 *
 * `PRECACHE_RESULT` is authoritative: it lands whether the pack was downloading
 * normally or had already been marked failed by the watchdog, because the
 * worker knows what it actually stored.
 */
export function reduceContentCacheMessage(
  state: ContentCacheState,
  data: { type?: string; packId?: string; allCached?: boolean; urls?: Array<{ cached: boolean }>; done?: number; total?: number; results?: PrecacheResult[] },
): ContentCacheState {
  if (!data || !data.type || !data.packId) return state;
  const packId = data.packId;
  switch (data.type) {
    case "CONTENT_CACHE_STATUS": {
      const urls = data.urls ?? [];
      const next: DownloadState = data.allCached
        ? "cached"
        : urls.length > 0 && urls.every((r) => r.cached === false)
          ? "not-cached"
          : "partial";
      return { ...state, states: { ...state.states, [packId]: next } };
    }
    case "PRECACHE_PROGRESS": {
      return {
        ...state,
        progress: { ...state.progress, [packId]: { done: data.done ?? 0, total: data.total ?? 0 } },
      };
    }
    case "PRECACHE_RESULT": {
      const results = data.results ?? [];
      const allOk = results.length > 0 && results.every((r) => r.ok);
      const progress = { ...state.progress };
      delete progress[packId];
      return { ...state, states: { ...state.states, [packId]: allOk ? "cached" : "error" }, progress };
    }
    case "CONTENT_REMOVED": {
      return { ...state, states: { ...state.states, [packId]: "not-cached" } };
    }
    default:
      return state;
  }
}

/** The watchdog firing: the attempt failed, nothing was downloaded, retryable. */
export function markPrecacheFailed(state: ContentCacheState, packId: string): ContentCacheState {
  const progress = { ...state.progress };
  delete progress[packId];
  return { ...state, states: { ...state.states, [packId]: "error" }, progress };
}

export interface PrecacheWatchdog {
  /** A download started: begin watching for silence. */
  arm: (packId: string) => void;
  /** A progress message arrived: the worker is alive, restart the clock. */
  noteProgress: (packId: string) => void;
  /** The worker answered: stop watching. */
  done: (packId: string) => void;
  /** Drop every timer (unmount). */
  dispose: () => void;
}

export function createPrecacheWatchdog(options: {
  onSilent: (packId: string) => void;
  silenceMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}): PrecacheWatchdog {
  const silenceMs = options.silenceMs ?? PRECACHE_SILENCE_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const clear = (packId: string) => {
    const handle = timers.get(packId);
    if (handle !== undefined) {
      clearTimer(handle);
      timers.delete(packId);
    }
  };

  const arm = (packId: string) => {
    clear(packId);
    timers.set(
      packId,
      setTimer(() => {
        timers.delete(packId);
        options.onSilent(packId);
      }, silenceMs),
    );
  };

  return {
    arm,
    noteProgress: arm,
    done: clear,
    dispose: () => {
      for (const handle of timers.values()) clearTimer(handle);
      timers.clear();
    },
  };
}
