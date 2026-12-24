// ---------------------------------------------------------------------------
// The relay's bearer check, kept separate from the SMTP machinery so it can be
// tested without a socket.
//
// Why this file exists: the relay worker had no tests at all — no test script,
// no test file, and no CI job that referenced the package — so every change to
// its authentication shipped unverified. The check itself is a few lines that a
// wrong edit turns into an open relay, which is the one mistake in this package
// that costs someone their Gmail account.
//
// The defect this shape prevents: the expected value used to be built as
// `"Bearer " + env.EMAIL_TOKEN`, so an instance with EMAIL_TOKEN unset compared
// the caller's header against the literal string "Bearer undefined". Anyone who
// guessed that string had an unauthenticated relay. A missing secret is a
// misconfigured instance, not a caller error, so it answers 500 and never
// authenticates.
// ---------------------------------------------------------------------------

/** Constant-time-enough equality for the shared bearer token. */
export function tokenMatches(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The slice of the worker's environment this check needs. */
export interface RelayAuthEnv {
  EMAIL_TOKEN?: string;
}

/**
 * @returns a Response to send when the caller may not relay, or null when the
 * bearer is correct.
 */
export function relayAuthFailure(
  request: Request,
  env: RelayAuthEnv,
  log: (message: string) => void = (message) => console.error(message),
): Response | null {
  const secret = (env.EMAIL_TOKEN ?? "").trim();
  // A short token is a guessable token: this bearer is the only thing
  // between the public internet and the operator's Gmail account, and the
  // documented setup generates 32 random bytes. Refuse to run with less
  // than 16 characters rather than relay on a password someone chose.
  if (secret.length < 16) {
    log("email relay: EMAIL_TOKEN is not configured (or shorter than 16 characters) — refusing to send");
    return Response.json({ error: "Relay is not configured" }, { status: 500 });
  }
  const auth = request.headers.get("authorization") ?? "";
  if (!tokenMatches(auth, `Bearer ${secret}`)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}
