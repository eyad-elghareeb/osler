/**
 * This plugin's browser footprint for uninstall purge, declared in the
 * plugin folder. The host registry (plugins/_host/local-purge.ts) only
 * connects these entries; Simulator package, geometry and install state; checked host callback, same contract as the calculator.
 */

import type { LocalPurgeEntry } from "@plugins/_host/local-purge";

export const LOCAL_PURGE_ENTRY: LocalPurgeEntry = { localKeys: () => ["osler-upsilon-geometry-v1", "osler-upsilon-install-v1"], indexedDb: ["osler-upsilon-simulator"], caches: [], custom: true };
