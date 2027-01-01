/**
 * This plugin's browser footprint for uninstall purge, declared in the
 * plugin folder. The host registry (plugins/_host/local-purge.ts) only
 * connects these entries; The library database is deleted by the checked host callback
 * (custom): it closes the plugin's own connection first and reports a
 * blocked delete. The enabled flag is a plain local key. The indexedDb
 * entry is a fallback delete if a caller ever forgets the callback:
 * the library must never survive uninstall by omission.
 */

import type { LocalPurgeEntry } from "@plugins/_host/local-purge";

export const LOCAL_PURGE_ENTRY: LocalPurgeEntry = { localKeys: () => ["osler-my-content-enabled-v1"], indexedDb: ["osler-my-content"], caches: [], custom: true };
