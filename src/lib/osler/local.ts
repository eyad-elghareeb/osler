/**
 * The one place the app touches `localStorage` directly.
 *
 * Storage access throws in more contexts than it looks: Safari's "Block All
 * Cookies" setting makes `localStorage.getItem` raise a SecurityError, a full
 * quota makes `setItem` throw, and a third-party embed can be partitioned away
 * entirely. A bare read in a `useState` initializer therefore takes the page
 * down instead of rendering defaults, and a bare write in a click handler
 * throws with nothing on screen to say why the setting did not stick.
 *
 * Reads fall back. Writes report whether they landed, so a surface can say the
 * change will not survive a reload instead of showing a saved state that is not
 * there. `scripts/audit-local-storage.mjs` keeps new direct calls out.
 */

export function readLocal(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeLocal(key: string, value: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeLocal(key: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
