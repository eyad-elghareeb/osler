/**
 * Random id with a legacy fallback.
 *
 * `crypto.randomUUID()` is a WebKit/iOS 15.4 global: on anything older the
 * property is absent and calling it throws
 * `crypto.randomUUID is not a function`. Every caller must go through this
 * helper, never the global directly — the call sites are user actions
 * (opening the AI assistant, saving a note, highlighting text, filing a
 * support ticket), so a throw there breaks the feature on older devices.
 *
 * The fallback is UUID-shaped, not merely unique. Some ids cross a server
 * boundary that only honours the UUID shape — the analytics worker keys
 * each event row on the client-minted id and discards a non-UUID one,
 * minting a fresh id per delivery instead, so a re-queued batch on an old
 * device stored (and charged the daily write cap for) every event twice.
 * A fallback that merely looks different reopens that on every surface
 * with the same contract, so the shape is the contract here.
 */
export function randomId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // crypto exists but threw (locked-down context) — use the fallback below.
  }
  const bytes = new Uint8Array(16);
  try {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      crypto.getRandomValues(bytes);
    } else {
      throw new Error("no getRandomValues");
    }
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  // Version 4 / variant bits, so the fallback is a well-formed UUID and
  // not just UUID-shaped punctuation around hex.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Unguessable nonce for security bindings (e.g. the Google handoff).
 * Unlike randomId there is no Math.random fallback: if the platform
 * has no cryptographic randomness this throws, so the caller fails
 * closed instead of minting a predictable nonce.
 */
export function randomNonce(): string {
  const bytes = new Uint8Array(32);
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("crypto.getRandomValues unavailable");
  }
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
