/**
 * Shared time formatters. Single source of truth — previously duplicated
 * across qbank/shared, session-history and tracker-preview with identical
 * bodies.
 */

/** Seconds → clock string: "mm:ss", or "h:mm:ss" past an hour. Clamps
 *  negatives to 0, floors fractions (61.5 is "01:01", not "01:1.5"), and
 *  reads a non-finite input as 0 rather than printing "NaN:NaN". */
export function formatTime(sec: number): string {
  sec = Number.isFinite(sec) ? Math.max(0, Math.floor(sec)) : 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0)
    return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
}

/** Compact duration for a single question — "42s" or "1m 12s". */
export function formatMs(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : 0;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/**
 * Wall-clock length of a session in seconds, excluding paused stretches.
 * Completed sessions carry their accumulated pause total (`pausedMs`), so a
 * long pause never inflates reported study time. Sessions saved before pause
 * accounting existed simply have no `pausedMs` and read as before.
 */
export function sessionDurationSec(
  s: { startedAt?: number; completedAt?: number; pausedMs?: number },
  now = Date.now(),
): number {
  const elapsed = (s.completedAt ?? now) - (s.startedAt ?? 0) - (s.pausedMs ?? 0);
  // A corrupt timestamp makes elapsed NaN, and Math.max(0, NaN) is NaN.
  return Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed / 1000)) : 0;
}
