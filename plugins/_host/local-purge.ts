import { removeLocal } from "@/lib/osler/local";

/**
 * Uninstall local-purge registry: connects every official plugin's
 * self-declared browser footprint (plugins/<name>/src/purge.ts).
 * Server uninstall deletes the install,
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

import { LOCAL_PURGE_ENTRY as ankiPurge } from "@plugins/anki/src/purge";
import { LOCAL_PURGE_ENTRY as excalidrawPurge } from "@plugins/excalidraw/src/purge";
import { LOCAL_PURGE_ENTRY as googleTranslatePurge } from "@plugins/google-translate/src/purge";
import { LOCAL_PURGE_ENTRY as myContentPurge } from "@plugins/my-content/src/purge";
import { LOCAL_PURGE_ENTRY as notionLibraryPurge } from "@plugins/notion-library/src/purge";
import { LOCAL_PURGE_ENTRY as pomodoroPurge } from "@plugins/pomodoro/src/purge";
import { LOCAL_PURGE_ENTRY as spotlightPurge } from "@plugins/spotlight/src/purge";
import { LOCAL_PURGE_ENTRY as studyTrackerPurge } from "@plugins/study-tracker/src/purge";
import { LOCAL_PURGE_ENTRY as upsilonPurge } from "@plugins/upsilon/src/purge";
import { LOCAL_PURGE_ENTRY as urworldPurge } from "@plugins/urworld/src/purge";
import { LOCAL_PURGE_ENTRY as voiceDictationPurge } from "@plugins/voice-dictation/src/purge";
import { LOCAL_PURGE_ENTRY as webhooksPurge } from "@plugins/webhooks/src/purge";

/**
 * Connection only: each plugin declares its own browser footprint in
 * plugins/<name>/src/purge.ts. The calculator entry stays inline here
 * until its owning lane moves it into plugins/calculator/ (documented
 * exception in scripts/audit-plugin-boundaries.mjs).
 */
export const LOCAL_PURGE_REGISTRY: Record<string, LocalPurgeEntry> = {
  "osler.anki": ankiPurge,
  "osler.calculator": {
    localKeys: () => ["osler-calculator-geometry-v1", "osler-calculator-install-v1"],
    indexedDb: ["osler-calculator-firmware"], caches: [],
    // Checked host callback: resets the live engine (a booted ROM
    // must not outlive uninstall in memory) and reports a blocked
    // firmware-database delete instead of claiming success.
    custom: true,
  },
  "osler.excalidraw": excalidrawPurge,
  "osler.google-translate": googleTranslatePurge,
  "osler.my-content": myContentPurge,
  "osler.notion-library": notionLibraryPurge,
  "osler.pomodoro": pomodoroPurge,
  "osler.spotlight": spotlightPurge,
  "osler.study-tracker": studyTrackerPurge,
  "osler.upsilon": upsilonPurge,
  "osler.urworld": urworldPurge,
  "osler.voice-dictation": voiceDictationPurge,
  "osler.webhooks": webhooksPurge,
};

export const OFFICIAL_PLUGIN_IDS = Object.keys(LOCAL_PURGE_REGISTRY);

export interface LocalPurgeDeps {
  userId?: string | null;
  removeLocal?: (key: string) => void;
  deleteDatabase?: (name: string) => Promise<unknown>;
  deleteCache?: (name: string) => Promise<unknown>;
  custom?: Record<string, () => Promise<unknown>>;
}

function deleteDatabase(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve(true);
      request.onerror = () => resolve(false);
      // A blocked delete (another tab holding it open) must not hang
      // the uninstall — but it must not report success either: the
      // firmware/simulator/library is still on the device.
      request.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Best-effort but honest: every step runs even if an earlier one
 * fails, and the purge never throws into the uninstall flow (the
 * server delete has already happened) — instead it resolves false
 * when any checked step (database/cache/custom callback) could not
 * confirm deletion, so the UI can say the local data remains rather
 * than claiming a clean uninstall. Unknown/community ids purge
 * trivially (true): they declare no local state.
 *
 * The custom callback runs FIRST: it closes the plugin's own
 * connections and resets live engines, which is what lets the
 * registry's database deletes actually land (and stops a callback
 * that rewrites a flag key from resurrecting it after removal).
 */
export async function purgePluginLocalData(
  pluginId: string, deps: LocalPurgeDeps = {},
): Promise<boolean> {
  const entry = LOCAL_PURGE_REGISTRY[pluginId];
  if (!entry) return true;
  let purged = true;
  if (entry.custom) {
    // A required host callback the caller forgot is not a clean
    // purge: tracker records / a live engine would remain while the
    // UI claimed success. Registry steps below still run.
    if (!deps.custom?.[pluginId]) purged = false;
    else {
      try {
        if ((await deps.custom[pluginId]()) === false) purged = false;
      } catch { purged = false; }
    }
  }
  const remove = deps.removeLocal ?? removeLocal;
  for (const key of entry.localKeys(deps.userId ?? null)) {
    try { remove(key); } catch { /* keep purging */ }
  }
  const dropDb = deps.deleteDatabase ?? deleteDatabase;
  for (const name of entry.indexedDb) {
    try {
      if ((await dropDb(name)) === false) purged = false;
    } catch { purged = false; }
  }
  const dropCache = deps.deleteCache
    ?? ((name: string) => ("caches" in window ? caches.delete(name) : Promise.resolve(true)));
  for (const name of entry.caches) {
    // caches.delete resolves false when the cache never existed —
    // that is already-purged, not a failure.
    try { await dropCache(name); } catch { purged = false; }
  }
  return purged;
}
