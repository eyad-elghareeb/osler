/**
 * The one cache shape the local stores share.
 *
 * `storage.ts` had grown five copies of the same four lines — a cache
 * variable, a hydration flag, a subscriber set and an eager hydrate at module
 * load — plus two hand-written lists of which variables a wipe clears. The
 * lists had drifted from the stores they describe: `foldersCache` and
 * `cachedFlashcardSettings` were in neither, so "delete all local data" left
 * folder names and flashcard settings readable from memory until reload.
 *
 * A store here owns: the value, whether it has been loaded, the in-flight load
 * (so two callers share one read), the subscribers, and its own reset. The
 * registry gives a wipe one call instead of a list that has to be remembered.
 *
 * Deliberately free of DOM, IndexedDB and app imports: the stores keep their
 * own loaders and their own repair logic, which is the part that differs
 * between them and the part worth reading.
 */

export interface CachedStore<T> {
  readonly name: string;
  /** The value if loaded, else null. Never triggers a load. */
  getSync(): T | null;
  isHydrated(): boolean;
  /** Load once; concurrent callers share the same promise. */
  ensure(): Promise<T>;
  /** Replace the value and notify subscribers. */
  set(value: T): void;
  /** Returns an unsubscribe function. */
  subscribe(cb: () => void): () => void;
  /** Forget the value and the hydration flag, so the next `ensure` reloads. */
  reset(): void;
}

export interface CachedStoreOptions<T> {
  /** Used in warnings; not otherwise meaningful. */
  name: string;
  /** Reads the value from wherever it lives. */
  load: () => Promise<T>;
  /**
   * What a failed load yields. A store whose UI can render sensible defaults
   * passes one; a store whose failure must reach the caller omits it, and the
   * error propagates with the store left un-hydrated so a later read retries.
   */
  fallback?: T;
  /** Extra notification after `set` (a store's own window event). */
  onChange?: () => void;
}

function notify(subscribers: Set<() => void>): void {
  subscribers.forEach((cb) => {
    try {
      cb();
    } catch (e) {
      // One broken subscriber must not stop the rest: a component that threw
      // during render would otherwise freeze every other listener.
      console.warn(e);
    }
  });
}

export function createCachedStore<T>(options: CachedStoreOptions<T>): CachedStore<T> {
  const { name, load, onChange } = options;
  const hasFallback = "fallback" in options;
  const subscribers = new Set<() => void>();
  let value: T | null = null;
  let hydrated = false;
  let inFlight: Promise<T> | null = null;

  const settle = (next: T): T => {
    value = next;
    hydrated = true;
    return next;
  };

  const store: CachedStore<T> = {
    name,
    getSync: () => value,
    isHydrated: () => hydrated,
    ensure(): Promise<T> {
      if (hydrated && value !== null) return Promise.resolve(value);
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          return settle(await load());
        } catch (e) {
          if (hasFallback) return settle(options.fallback as T);
          // No fallback: leave the store un-hydrated so the next read retries,
          // and let the caller see the failure rather than a silent empty value.
          console.warn(`local store "${name}" failed to load`, e);
          throw e;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
    set(next: T) {
      settle(next);
      notify(subscribers);
      onChange?.();
    },
    subscribe(cb: () => void) {
      subscribers.add(cb);
      return () => {
        subscribers.delete(cb);
      };
    },
    reset() {
      value = null;
      hydrated = false;
      inFlight = null;
    },
  };

  localCacheRegistry.register(store);
  return store;
}

/**
 * Every store that should be cleared when local data is wiped.
 *
 * The point is that a wipe names nothing: it calls `resetAll()`. A store added
 * later registers itself by existing, so it cannot be forgotten the way
 * `foldersCache` and `cachedFlashcardSettings` were.
 */
export const localCacheRegistry = {
  stores: new Set<{ reset: () => void }>(),
  register(store: { reset: () => void }): void {
    this.stores.add(store);
  },
  size(): number {
    return this.stores.size;
  },
  resetAll(): void {
    this.stores.forEach((s) => {
      try {
        s.reset();
      } catch (e) {
        console.warn(e);
      }
    });
  },
};
