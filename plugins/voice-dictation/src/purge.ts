/**
 * This plugin's browser footprint for uninstall purge, declared in the
 * plugin folder. The host registry (plugins/_host/local-purge.ts) only
 * connects these entries; The ~31MB speech model cache.
 */

import type { LocalPurgeEntry } from "@plugins/_host/local-purge";

export const LOCAL_PURGE_ENTRY: LocalPurgeEntry = { localKeys: () => [], indexedDb: [], caches: ["osler-voice-dictation-v1"], custom: false };
