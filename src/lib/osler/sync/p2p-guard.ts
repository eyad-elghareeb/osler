/**
 * Peer-to-peer sync is switched off until it has a pairing secret.
 *
 * Discovery runs on the public broker.emqx.io with a 4-character room code and
 * no credentials, presence messages are trusted as sent, and an accepted payload
 * merges with last-writer-wins. A stranger in the room could appear as the
 * user's other device. Nothing in this build sends over the channel anyway, so
 * turning it off removes risk and no working feature.
 *
 * The transport, panels and QR code stay in the tree behind this one flag so a
 * pairing-secret design can reuse them. Flip it only together with that design.
 */
export const P2P_SYNC_ENABLED = false;

/** How far past "now" a payload timestamp may be before it is refused. */
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

const TS_KEY = /(updatedat|timestamp|version|createdat|reviewedat|lastreviewed)$/i;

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
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (typeof value === "number" && TS_KEY.test(key) && value > ceiling) {
        throw new Error(`Refused: ${path}${key} is dated in the future`);
      }
      if (value && typeof value === "object") walk(value, `${path}${key}.`);
    }
  };
  walk(payload, "");
}
