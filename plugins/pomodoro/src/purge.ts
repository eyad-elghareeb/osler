/**
 * This plugin's browser footprint for uninstall purge, declared in the
 * plugin folder. The host registry (plugins/_host/local-purge.ts) only
 * connects these entries; Timer state and widget position, account-scoped variants included.
 */

import type { LocalPurgeEntry } from "@plugins/_host/local-purge";

export const LOCAL_PURGE_ENTRY: LocalPurgeEntry = {
  localKeys: (userId) => [
    "osler-pomodoro-state-v1", "osler-pomodoro-pos-v1",
    ...(userId
      ? [`osler-pomodoro-state-v1:${userId}`, `osler-pomodoro-pos-v1:${userId}`]
      : []),
  ],
  indexedDb: [], caches: [], custom: false,
};
