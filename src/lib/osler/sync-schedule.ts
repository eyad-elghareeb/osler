/**
 * When a cloud-sync cycle may run, as a pure decision.
 *
 * A push cycle writes 5 D1 rows per changed kind (snapshot claim
 * dance plus the document; measured: 21 rows_written for three
 * kinds), and studying dirties qbank/sessions/tracker on nearly
 * every answer. At the old 20s minimum interval a student answering
 * steadily synced ~180 cycles an hour. The minimum is now 45s —
 * local state is already durable in IndexedDB and dirty kinds
 * persist across reloads, so the cost is cross-device freshness,
 * not safety — with two bypasses that keep freshness where it
 * matters:
 *
 *   - a realtime poke (another device just pushed) pulls at once;
 *   - hiding the tab flushes pending kinds immediately, so leaving
 *     the app is the sync point a student expects it to be.
 */
export const SYNC_MIN_INTERVAL_MS = 45_000;
/** Settings-only dirt (epub position writes every 1.5s while reading)
 *  must not drive the 45s cycle: the whole settings document re-pushes
 *  each time. It piggybacks other kinds, flushes on tab-hide, and
 *  otherwise waits this long. */
export const SYNC_SETTINGS_ONLY_INTERVAL_MS = 5 * 60_000;

export function syncDelayMs(opts: {
  now: number;
  lastSyncAt: number;
  /** Kinds a realtime poke announced; non-empty means pull now. */
  pokeKinds?: readonly string[];
  /** Tab-hide flush: push pending kinds without waiting. */
  flush?: boolean;
  dirtyKinds?: readonly string[];
}): number {
  if (opts.flush || (opts.pokeKinds && opts.pokeKinds.length > 0)) return 0;
  const settingsOnly = opts.dirtyKinds !== undefined && opts.dirtyKinds.length > 0 && opts.dirtyKinds.every((k) => k === "settings");
  const interval = settingsOnly ? SYNC_SETTINGS_ONLY_INTERVAL_MS : SYNC_MIN_INTERVAL_MS;
  const since = opts.now - opts.lastSyncAt;
  return since >= interval ? 0 : interval - since;
}
