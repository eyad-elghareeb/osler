import { removeLocal } from "@/lib/osler/local";

/**
 * Uninstall local-purge registry: every official plugin's browser
 * footprint in one place. Server uninstall deletes the install,
 * settings, data and webhooks; anything a first-party plugin kept in
 * this browser (firmware/simulator packages, geometry, timer state,
 * prefs, the Anki link, the dictation model cache, tracker records)
 * must go too — previously only calculator/Upsilon/tracker were
 * cleared, by hand, in the settings section, and the rest lingered
 * for the next account on a shared device.
 *
 * Plugins with no local footprint still get an entry (empty) so a
 * new official plugin cannot silently skip the registry: the test
 * pins the full official list. Community plugins declare no local
 * state (manifest-only, no code), so an unknown id is a no-op.
 */
export interface LocalPurgeEntry {
  /** localStorage keys (via @/lib/osler/local), account-scoped keys
   *  built from the signed-in user id when given. */
  localKeys: (userId: string | null) => string[];
  /** IndexedDB database names to delete. */
  indexedDb: string[];
  /** Cache Storage names to delete. */
  caches: string[];
  /** Needs a host callback (e.g. the tracker store purge). */
  custom: boolean;
}

const none = (): LocalPurgeEntry => ({
  localKeys: () => [], indexedDb: [], caches: [], custom: false,
});

export const LOCAL_PURGE_REGISTRY: Record<string, LocalPurgeEntry> = {
  "osler.anki": {
    // AnkiConnect link state (enabled/desktop-verified/last deck).
    localKeys: () => ["osler-anki-link-v1"], indexedDb: [], caches: [], custom: false,
  },
  "osler.calculator": {
    localKeys: () => ["osler-calculator-geometry-v1", "osler-calculator-install-v1"],
    indexedDb: ["osler-calculator-firmware"], caches: [], custom: false,
  },
  // Scenes live in server plugin data, deleted by server uninstall.
  "osler.excalidraw": none(),
  "osler.google-translate": none(),
  "osler.my-content": {
    // The library database ("osler-my-content") is deleted by the
    // checked host callback (custom): it closes the plugin's own
    // connection first and reports a blocked delete, which the
    // registry's best-effort delete cannot. The enabled flag is a
    // plain local key.
    localKeys: () => ["osler-my-content-enabled-v1"],
    indexedDb: [], caches: [], custom: true,
  },
  // Links live in server plugin data, deleted by server uninstall.
  "osler.notion-library": none(),
  "osler.pomodoro": {
    localKeys: (userId) => [
      "osler-pomodoro-state-v1", "osler-pomodoro-pos-v1",
      ...(userId
        ? [`osler-pomodoro-state-v1:${userId}`, `osler-pomodoro-pos-v1:${userId}`]
        : []),
    ],
    indexedDb: [], caches: [], custom: false,
  },
  "osler.spotlight": none(),
  "osler.study-tracker": { ...none(), custom: true },
  "osler.upsilon": {
    localKeys: () => ["osler-upsilon-geometry-v1", "osler-upsilon-install-v1"],
    indexedDb: ["osler-upsilon-simulator"], caches: [], custom: false,
  },
  "osler.urworld": {
    localKeys: () => [
      "osler-urworld-prefs",
      // Pre-rename saved-preference keys: purged on uninstall, never written.
      "osler-uworld-prefs", // trademark-audit: legacy-migration
      "osler-uworld-explanation-width", // trademark-audit: legacy-migration
    ],
    indexedDb: [], caches: [], custom: false,
  },
  "osler.voice-dictation": {
    // The ~31MB speech model cache.
    localKeys: () => [], indexedDb: [], caches: ["osler-voice-dictation-v1"], custom: false,
  },
  // Webhook rows/secrets are server-side, deleted by server uninstall.
  "osler.webhooks": none(),
};

export const OFFICIAL_PLUGIN_IDS = Object.keys(LOCAL_PURGE_REGISTRY);

export interface LocalPurgeDeps {
  userId?: string | null;
  removeLocal?: (key: string) => void;
  deleteDatabase?: (name: string) => Promise<unknown>;
  deleteCache?: (name: string) => Promise<unknown>;
  custom?: Record<string, () => Promise<unknown>>;
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      // A blocked delete (another tab holding it open) must not hang
      // the uninstall; the database is orphaned either way.
      request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Best-effort: every step runs even if an earlier one fails, and the
 * purge never throws into the uninstall flow (the server delete has
 * already happened; a stuck local key must not report failure).
 */
export async function purgePluginLocalData(
  pluginId: string, deps: LocalPurgeDeps = {},
): Promise<void> {
  const entry = LOCAL_PURGE_REGISTRY[pluginId];
  if (!entry) return;
  const remove = deps.removeLocal ?? removeLocal;
  for (const key of entry.localKeys(deps.userId ?? null)) {
    try { remove(key); } catch { /* keep purging */ }
  }
  const dropDb = deps.deleteDatabase ?? deleteDatabase;
  for (const name of entry.indexedDb) {
    try { await dropDb(name); } catch { /* keep purging */ }
  }
  const dropCache = deps.deleteCache
    ?? ((name: string) => ("caches" in window ? caches.delete(name) : Promise.resolve(false)));
  for (const name of entry.caches) {
    try { await dropCache(name); } catch { /* keep purging */ }
  }
  if (entry.custom && deps.custom?.[pluginId]) {
    try { await deps.custom[pluginId](); } catch { /* keep purging */ }
  }
}
