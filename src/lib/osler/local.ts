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
 * there. `scripts/audit-local-storage.mjs` keeps new direct calls out; it
 * watches `sessionStorage` the same way.
 */

/** The store, or null when there is none or reading it is refused. */
function store(): Storage | null {
  try {
    // `window` first: in a browser it is the same object as globalThis, and in
    // a test harness it is whichever stub the harness installed.
    const win = (globalThis as { window?: { localStorage?: Storage } }).window;
    return win?.localStorage ?? globalThis.localStorage ?? null;
  } catch {
    // Reading the property itself throws when storage is blocked.
    return null;
  }
}

export function readLocal(key: string): string | null {
  try {
    return store()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeLocal(key: string, value: string): boolean {
  try {
    const ls = store();
    if (!ls) return false;
    ls.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeLocal(key: string): boolean {
  try {
    const ls = store();
    if (!ls) return false;
    ls.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Every local key with this prefix (account-scoped variants included),
 *  for purges that must scrub a key family across accounts on a shared
 *  device without knowing each account's suffix. */
export function localKeysWithPrefix(prefix: string): string[] {
  try {
    const ls = store();
    if (!ls) return [];
    const keys: string[] = [];
    for (let i = 0; i < ls.length; i += 1) {
      const key = ls.key(i);
      if (key && key.startsWith(prefix)) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

/* ── Per-tab storage ───────────────────────────────────────────────────
 * `sessionStorage` has the same failure modes as `localStorage` (Safari's
 * "Block All Cookies" refuses both), and the cloud session lives there, so it
 * needs the same door.
 */

function sessionStore(): Storage | null {
  try {
    const win = (globalThis as { window?: { sessionStorage?: Storage } }).window;
    return win?.sessionStorage ?? globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function readSession(key: string): string | null {
  try {
    return sessionStore()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeSession(key: string, value: string): boolean {
  try {
    const store = sessionStore();
    if (!store) return false;
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeSession(key: string): boolean {
  try {
    const store = sessionStore();
    if (!store) return false;
    store.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
