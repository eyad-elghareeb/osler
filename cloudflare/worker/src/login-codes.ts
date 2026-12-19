/**
 * One-time codes mailed to an account's address.
 *
 * Two uses, one mechanism:
 *
 *   * `login` — a student who cannot or does not want to type a password asks
 *     for a six-digit code, gets it in their inbox, and types it into the tab
 *     they are already studying in. This is the reason it is a code and not a
 *     link: the device that needs the session is the one doing the typing, so
 *     a link opened on a phone would sign in the phone and leave the iPad
 *     where the student actually works. A code is also immune to mail
 *     scanners that fetch every URL in a message, and it keeps a bearer out
 *     of a URL — the same rule the guest/media token split was built on.
 *
 *   * `verify_address` — proof that the person asking still controls the
 *     address on the account. Needed before the address can be moved, and
 *     before an account created by Google (which has no password at all) can
 *     gain one. Without it, a stolen session is a permanent takeover: set a
 *     password, or move the address, and the attacker never needs the session
 *     again.
 *
 * Everything a wrong guess costs is counted in the row: `attempts` caps the
 * guesses against one code, `consumed_at` makes it single-use, and a new code
 * revokes the previous one so a fan-out of live codes cannot accumulate.
 *
 * Codes are stored as SHA-256 of `<purpose>:<user id>:<code>` under a fixed
 * label. That is enough because the code is short-lived, single-use, capped at
 * five guesses, and bound to one account — an offline attacker would need the
 * database *and* the user id *and* a live row to make a dent, and the online
 * attacker is stopped by the attempt cap long before 10^6 guesses.
 */

export const LOGIN_CODE_DIGITS = 6;

/** How long a code stays usable. Long enough to survive a slow mail hop and a
 *  student finishing the paragraph they were reading; short enough that a code
 *  glimpsed over a shoulder on a shared iPad is worthless by the time it is
 *  typed. */
export const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;

/** How long before another code may be issued for the same account and
 *  purpose. Stops the endpoint being a way to make someone else's phone buzz,
 *  and stops a mistyped address from spending the mail quota. */
export const LOGIN_CODE_RESEND_MS = 60 * 1000;

/** Wrong guesses allowed against one code before it dies. Five is generous for
 *  a human who mistyped and hopeless for a script: 5/10^6 per code. */
export const LOGIN_CODE_MAX_ATTEMPTS = 5;

export type LoginCodePurpose = "login" | "verify_address";

export interface LoginCodeRow {
  id: string;
  user_id: string;
  purpose: LoginCodePurpose;
  code_hash: string;
  attempts: number;
  expires_at: number;
  consumed_at: number | null;
  created_at: number;
}

const HASH_LABEL = "osler-login-code-v1";

/**
 * A six-digit code.
 *
 * Rejection sampling rather than a bare modulo: a byte drawn modulo 10 would
 * make 0-5 slightly likelier than 6-9, and a code whose digits are not uniform
 * is a code with fewer effective guesses. The loop draws 32 bits at a time and
 * discards the top of the range that does not divide evenly.
 */
export function generateLoginCode(random?: () => number): string {
  const limit = 4_294_967_296 - (4_294_967_296 % 1_000_000);
  const draw = random ?? (() => {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0];
  });
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const value = draw() % 4_294_967_296;
    if (value < limit) return String(value % 1_000_000).padStart(LOGIN_CODE_DIGITS, "0");
  }
  // Unreachable in practice (the rejection rate is ~0.02%); a code is still
  // returned rather than throwing into a sign-in path.
  return String(draw() % 1_000_000).padStart(LOGIN_CODE_DIGITS, "0");
}

/** What a typed or pasted code becomes before comparison: spaces and dashes
 *  dropped, and anything that is not six digits refused outright so a pasted
 *  sentence never reaches the hash. */
export function normalizeLoginCode(input: unknown): string {
  if (typeof input !== "string") return "";
  const digits = input.replace(/[\s-]/g, "");
  return /^\d{6}$/.test(digits) ? digits : "";
}

/** The value stored in `login_codes.code_hash`. Domain-separated by purpose and
 *  account so a row moved between accounts (or between uses) cannot verify. */
export async function loginCodeHash(userId: string, purpose: LoginCodePurpose, code: string): Promise<string> {
  const data = new TextEncoder().encode(`${HASH_LABEL}:${purpose}:${userId}:${code}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Length-independent, value-independent comparison. The inputs here are
 *  hex digests of the same length, but comparing them with `===` would let the
 *  comparison itself answer faster the earlier it fails. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = String(a ?? "");
  const right = String(b ?? "");
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export type CodeVerdict =
  | { usable: true }
  | { usable: false; reason: "missing" | "consumed" | "expired" | "exhausted" };

/** Whether a stored row may still be spent. Pure, so the whole rule is one
 *  function a test can drive. */
export function codeVerdict(row: LoginCodeRow | null, nowMs: number): CodeVerdict {
  if (!row) return { usable: false, reason: "missing" };
  if (row.consumed_at !== null) return { usable: false, reason: "consumed" };
  if (row.expires_at <= nowMs) return { usable: false, reason: "expired" };
  if (row.attempts >= LOGIN_CODE_MAX_ATTEMPTS) return { usable: false, reason: "exhausted" };
  return { usable: true };
}

/**
 * Issue a code for an account, or report how long the caller must wait.
 *
 * The cooldown is enforced in the INSERT itself (`WHERE NOT EXISTS` a row for
 * this account and purpose inside the window), so two requests racing each
 * other cannot both mint a code. Revoking the previous live code rides in the
 * same batch: a person who asked twice because the first mail was slow ends up
 * with exactly one working code, the one in the newest mail.
 */
export async function issueLoginCode(
  db: D1Database,
  input: { userId: string; purpose: LoginCodePurpose; nowMs: number },
): Promise<{ code: string; expiresAt: number } | { retryAfterMs: number }> {
  const { userId, purpose, nowMs } = input;
  const code = generateLoginCode();
  const expiresAt = nowMs + LOGIN_CODE_TTL_MS;
  const result = await db
    .prepare(
      `INSERT INTO login_codes (id, user_id, purpose, code_hash, attempts, expires_at, consumed_at, created_at)
       SELECT ?, ?, ?, ?, 0, ?, NULL, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM login_codes WHERE user_id = ? AND purpose = ? AND created_at > ?
       )`,
    )
    .bind(crypto.randomUUID(), userId, purpose, await loginCodeHash(userId, purpose, code), expiresAt, nowMs, userId, purpose, nowMs - LOGIN_CODE_RESEND_MS)
    .run();
  if ((result.meta?.rows_written ?? 0) < 1) {
    return { retryAfterMs: LOGIN_CODE_RESEND_MS };
  }
  // The new code is the only live one. Best-effort: a failure here leaves an
  // older code usable until its own ten minutes run out, which is a smaller
  // problem than refusing to send the code that was just minted.
  await db
    .prepare("UPDATE login_codes SET consumed_at = ? WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL AND code_hash != ?")
    .bind(nowMs, userId, purpose, await loginCodeHash(userId, purpose, code))
    .run()
    .catch(() => {});
  return { code, expiresAt };
}

/** Give back a code that could not be delivered, so a retry is not blocked by
 *  the cooldown for a mail the student never received. */
export async function releaseLoginCode(db: D1Database, userId: string, purpose: LoginCodePurpose, code: string): Promise<void> {
  await db
    .prepare("DELETE FROM login_codes WHERE user_id = ? AND purpose = ? AND code_hash = ? AND consumed_at IS NULL")
    .bind(userId, purpose, await loginCodeHash(userId, purpose, code))
    .run()
    .catch(() => {});
}

export type SpendResult =
  | { ok: true }
  | { ok: false; reason: "missing" | "consumed" | "expired" | "exhausted" | "mismatch" };

/**
 * Spend a code, once.
 *
 * Order matters: the row is read, the guess is compared, and only then is the
 * row consumed — with the `consumed_at IS NULL` guard on the UPDATE, so two
 * requests holding the same correct code cannot both get a session.
 *
 * A wrong guess costs one attempt and, on the last one, kills the code. That is
 * the only thing standing between a six-digit code and a script, so it is not
 * best-effort: if the counter cannot be written, the guess is refused rather
 * than silently allowed to try again.
 */
export async function spendLoginCode(
  db: D1Database,
  input: { userId: string; purpose: LoginCodePurpose; code: string; nowMs: number },
): Promise<SpendResult> {
  const { userId, purpose, code, nowMs } = input;
  const row = await db
    .prepare(
      "SELECT * FROM login_codes WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
    )
    .bind(userId, purpose)
    .first<LoginCodeRow>();
  const verdict = codeVerdict(row, nowMs);
  if (!verdict.usable) return { ok: false, reason: verdict.reason };
  const live = row as LoginCodeRow;

  if (!constantTimeEqual(live.code_hash, await loginCodeHash(userId, purpose, code))) {
    const next = live.attempts + 1;
    const spent = next >= LOGIN_CODE_MAX_ATTEMPTS ? nowMs : null;
    const bumped = await db
      .prepare("UPDATE login_codes SET attempts = ?, consumed_at = COALESCE(consumed_at, ?) WHERE id = ? AND consumed_at IS NULL")
      .bind(next, spent, live.id)
      .run();
    if ((bumped.meta?.rows_written ?? 0) < 1) return { ok: false, reason: "consumed" };
    return { ok: false, reason: "mismatch" };
  }

  const spent = await db
    .prepare("UPDATE login_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
    .bind(nowMs, live.id)
    .run();
  if ((spent.meta?.rows_written ?? 0) < 1) return { ok: false, reason: "consumed" };
  return { ok: true };
}
