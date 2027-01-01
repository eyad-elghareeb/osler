/**
 * Peer-to-peer sync is switched off until it has a pairing secret.
 *
 * Discovery runs on the public broker.emqx.io with a 4-character room code and
 * no credentials, presence messages are trusted as sent, and an accepted payload
 * merges with last-writer-wins. A stranger in the room could appear as the
 * user's other device. Nothing in this build sends over the channel anyway, so
 * turning it off removes risk and no working feature.
 *
 * The transport and panels stay in the tree behind this one flag so a
 * pairing-secret design can reuse them. Flip it only together with that design.
 */
export const P2P_SYNC_ENABLED = false;

/** How far past "now" a payload timestamp may be before it is refused. */
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

const TS_KEY = /(updatedat|timestamp|version|createdat|reviewedat|lastreviewed|completedat|startedat|unlockedat|deletedat)$/i;

/**
 * Throw if any timestamp-like field in an incoming payload lies beyond the
 * ceiling. A far-future stamp would win every later last-writer-wins merge, so
 * one such record would pin its content permanently.
 */
export function assertSaneTimestamps(payload: unknown, now: number = Date.now()): void {
  const ceiling = now + MAX_FUTURE_SKEW_MS;
  const seen = new Set<unknown>();
  const walk = (node: unknown, path: string): void => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    // Bookmark/video-watch counters are bare { a, d } stamps: a future `a`
    // pins the entry live against every removal, a future `d` pins it
    // deleted against every re-add. Only an object shaped exactly like a
    // counter pair is judged this way, so ordinary a/d fields pass.
    const keys = Object.keys(node as Record<string, unknown>);
    if (keys.length > 0 && keys.every((k) => k === "a" || k === "d")) {
      for (const key of keys) {
        const value = (node as Record<string, unknown>)[key];
        if (typeof value === "number" && value > ceiling) {
          throw new Error(`Refused: ${path}${key} is dated in the future`);
        }
      }
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (typeof value === "number" && TS_KEY.test(key) && value > ceiling) {
        throw new Error(`Refused: ${path}${key} is dated in the future`);
      }
      if (value && typeof value === "object") walk(value, `${path}${key}.`);
    }
  };
  walk(payload, "");
}
