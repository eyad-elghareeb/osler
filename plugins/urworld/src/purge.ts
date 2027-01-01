/**
 * This plugin's browser footprint for uninstall purge, declared in the
 * plugin folder. The host registry (plugins/_host/local-purge.ts) only
 * connects these entries; Saved player preferences, including pre-rename keys (purged, never written).
 */

import type { LocalPurgeEntry } from "@plugins/_host/local-purge";

export const LOCAL_PURGE_ENTRY: LocalPurgeEntry = {
  localKeys: () => [
    "osler-urworld-prefs",
    "osler-urworld-explanation-width",
    "osler-uworld-prefs", // trademark-audit: legacy-migration
    "osler-uworld-explanation-width", // trademark-audit: legacy-migration
  ],
  indexedDb: [], caches: [], custom: false,
};
