/** Pure Turnstile siteverify response check, shared by the Worker and tests.
 *  Kept separate from the fetch so the token/action/hostname rules can be
 *  pinned without a network mock. */
export function turnstileResponseValid(
  payload: { success?: unknown; action?: unknown; hostname?: unknown },
  expectedAction: string | undefined,
  expectedHostname: string | null,
): boolean {
  if (payload?.success !== true) return false;
  // An empty/absent action (older widgets, test keys) is not a mismatch —
  // only a NON-empty action from a different widget is rejected. Otherwise a
  // precached PWA shell rolling one deploy behind the Worker could lock out
  // every signup.
  if (expectedAction && typeof payload.action === "string" && payload.action.trim() && payload.action !== expectedAction) return false;
  // Hostname comes from the configured origin, never from the client.
  if (expectedHostname && typeof payload.hostname === "string" && payload.hostname !== expectedHostname) return false;
  return true;
}
