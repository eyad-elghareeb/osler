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
 * The fallback is timestamp + `Math.random()` in base-36. It is not a UUID,
 * but it is unique enough for message keys, guest ids, and local record ids
 * on the devices that need it.
 */
export function randomId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // crypto exists but threw (locked-down context) — use the fallback below.
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}
