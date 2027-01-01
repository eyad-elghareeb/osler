/**
 * This plugin's browser footprint for uninstall purge, declared in the
 * plugin folder. The host registry (plugins/_host/local-purge.ts) only
 * connects these entries; No local footprint.
 */

import type { LocalPurgeEntry } from "@plugins/_host/local-purge";

export const LOCAL_PURGE_ENTRY: LocalPurgeEntry = { localKeys: () => [], indexedDb: [], caches: [], custom: false };
