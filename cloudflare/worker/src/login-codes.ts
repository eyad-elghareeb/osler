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

import { deletionGuardSql, insertUnlessDeleting } from "./mcp/auth";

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

/** The window the cumulative limits below count over. Rows are retained
 *  past expiry for this long (cron.ts prunes on created_at, not expiry)
 *  precisely so this count is the real issuance history, not whatever
 *  the last sweep left behind. */
export const LOGIN_CODE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Codes one account may be issued per purpose per window. The resend
 *  cooldown alone bounded a guesser only to five guesses a minute,
 *  forever — thousands a day against a six-digit code, plus a mail-bomb
 *  at the same rate. Ten codes is fifty guesses a day at most, and far
 *  more sign-ins than a student legitimately asks a code for. */
export const LOGIN_CODE_DAILY_CAP = 10;

/**
 * How long after the last issuance the next code may go out, given what
 * the window already holds. Escalates with issuance (a student who
 * keeps asking is probably not reading the mail; a script definitely
 * is not) and harder with exhausted codes — a code burned through all
 * five guesses is a failure signal, so the next issuance waits out a
 * lockout instead of handing the guesser a fresh five. Pure, so the
 * schedule is one function a test can drive.
 */
export function loginCodeCooldownMs(issuedInWindow: number, exhaustedInWindow: number): number {
  const byIssuance = issuedInWindow <= 1 ? LOGIN_CODE_RESEND_MS
    : issuedInWindow === 2 ? 2 * 60 * 1000
    : issuedInWindow === 3 ? 5 * 60 * 1000
    : issuedInWindow === 4 ? 10 * 60 * 1000
    : issuedInWindow === 5 ? 20 * 60 * 1000
    : 30 * 60 * 1000;
  const byFailure = exhaustedInWindow >= 3 ? 60 * 60 * 1000
    : exhaustedInWindow === 2 ? 30 * 60 * 1000
    : exhaustedInWindow === 1 ? 10 * 60 * 1000
    : 0;
  return Math.max(byIssuance, byFailure);
}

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
  const codeHash = await loginCodeHash(userId, purpose, code);
  // What the window already holds decides both the wait and the cap.
  // Read first for the schedule; the INSERT below re-checks the cap and
  // the cooldown threshold atomically, so racers cannot both mint past
  // either bound on a stale read.
  const windowStart = nowMs - LOGIN_CODE_WINDOW_MS;
  const stats = await db
    .prepare(
      `SELECT COUNT(*) AS issued,
              SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS exhausted,
              MAX(created_at) AS last_created
         FROM login_codes
        WHERE user_id = ? AND purpose = ? AND created_at > ?`,
    )
    .bind(LOGIN_CODE_MAX_ATTEMPTS, userId, purpose, windowStart)
    .first<{ issued: number; exhausted: number | null; last_created: number | null }>()
    .catch(() => null);
  const issuedInWindow = Number(stats?.issued ?? 0);
  if (issuedInWindow >= LOGIN_CODE_DAILY_CAP) {
    // The cap lifts when the oldest code in the window ages out; a day
    // is the honest outer bound to report. The login route still
    // answers ok:true — this number only reaches the account owner on
    // the address-proof door.
    return { retryAfterMs: LOGIN_CODE_WINDOW_MS };
  }
  const cooldownMs = loginCodeCooldownMs(issuedInWindow, Number(stats?.exhausted ?? 0));
  const lastCreated = stats?.last_created == null ? null : Number(stats.last_created);
  if (lastCreated !== null && lastCreated > nowMs - cooldownMs) {
    return { retryAfterMs: lastCreated + cooldownMs - nowMs };
  }
  // Deletion-guarded like every other credential mint: a code minted after
  // the deletion fence would resurrect if the intent rolled back. Refusal
  // reads as the cooldown to the caller — no new oracle.
  const inserted = await insertUnlessDeleting((guard) => db
    .prepare(
      `INSERT INTO login_codes (id, user_id, purpose, code_hash, attempts, expires_at, consumed_at, created_at)
       SELECT ?, ?, ?, ?, 0, ?, NULL, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM login_codes WHERE user_id = ? AND purpose = ? AND created_at > ?
       )
       AND (SELECT COUNT(*) FROM login_codes
             WHERE user_id = ? AND purpose = ? AND created_at > ?) < ?${guard ? deletionGuardSql("?") : ""}`,
    )
    .bind(...(guard
      ? [crypto.randomUUID(), userId, purpose, codeHash, expiresAt, nowMs, userId, purpose, nowMs - cooldownMs, userId, purpose, windowStart, LOGIN_CODE_DAILY_CAP, userId]
      : [crypto.randomUUID(), userId, purpose, codeHash, expiresAt, nowMs, userId, purpose, nowMs - cooldownMs, userId, purpose, windowStart, LOGIN_CODE_DAILY_CAP]))
    .run());
  if (!inserted) {
    return { retryAfterMs: cooldownMs };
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

/* ── when the proof cannot be asked for at all ───────────────────────────── */

/** Shown when an address change needs a code the instance cannot send.
 *
 *  Deliberately "ask whoever runs this instance" rather than "an administrator
 *  can change it": the admin routes can set a password but there is no route
 *  that moves an address, so naming a screen would be the same broken promise
 *  in a different place. */
export const NO_PROVIDER_ADDRESS_MESSAGE =
  "This instance has no email provider, so the address on this account cannot be changed from here. Ask whoever runs this instance.";

/** The same wall, for the first password. */
export const NO_PROVIDER_PASSWORD_MESSAGE =
  "This instance has no email provider, so a password cannot be set here — an administrator has to set one for you.";

/** The same wall, for self-deletion: without a password or a code, a
 *  stolen session alone must not be able to erase the account, so the
 *  deletion waits for whoever runs the instance. */
export const NO_PROVIDER_DELETION_MESSAGE =
  "This instance has no email provider, so this account cannot be deleted from here — an administrator has to delete it for you.";

/**
 * Whether a proof of address can be asked for, and what to say when it cannot.
 *
 * The requirement itself is right and is not weakened here: an account with no
 * password still has to prove the address it holds before the address moves or
 * a password appears. What would be wrong is offering the button on an instance
 * with no way to send the mail — the screen would promise a message that can
 * never arrive and leave the person with no route forward. So the answer names
 * who can do it instead.
 *
 * Kept as one function rather than inline in two handlers, so the address route
 * and the password route cannot drift into disagreeing about when the wall is
 * up.
 */
export function addressProofRefusal(input: {
  providerReady: boolean;
  hasPassword: boolean;
  purpose: "address" | "password" | "deletion";
}): { error: string; code: "address_change_needs_admin" | "password_needs_admin" | "deletion_needs_admin" } | null {
  if (input.hasPassword) return null;
  if (input.providerReady) return null;
  return input.purpose === "address"
    ? { error: NO_PROVIDER_ADDRESS_MESSAGE, code: "address_change_needs_admin" }
    : input.purpose === "password"
      ? { error: NO_PROVIDER_PASSWORD_MESSAGE, code: "password_needs_admin" }
      : { error: NO_PROVIDER_DELETION_MESSAGE, code: "deletion_needs_admin" };
}

export type SpendResult =
  | { ok: true }
  | { ok: false; reason: "missing" | "consumed" | "expired" | "exhausted" | "mismatch" };

/**
 * Spend a code, once.
 *
 * The attempt is CLAIMED before the guess is compared, in one atomic
 * increment guarded by the cap: `attempts = attempts + 1 … AND attempts < MAX`.
 * That ordering is the whole bound. The counter used to be read, compared
 * against, then written back as an absolute `attempts + 1` — so guesses fired
 * in parallel all read the same count, all compared, and all wrote the same
 * next count. Twenty parallel guesses were twenty comparisons against a
 * five-guess cap, and the per-IP verify bucket does not close that shape:
 * rotating addresses is exactly the distributed case the D1 login lockout
 * exists for. Claiming first means at most MAX guesses are ever compared,
 * however they arrive; a guess that cannot claim is refused uncompared.
 *
 * A correct guess on the last claimed attempt still spends the code: the
 * claim only counts, and consumption is the separate CAS below, so two
 * requests holding the same correct code cannot both get a session. A wrong
 * guess on the last attempt kills the code (`consumed_at` stamped), so the
 * right code is refused after it, exactly as after five sequential misses.
 */
export async function spendLoginCode(
  db: D1Database,
  input: { userId: string; purpose: LoginCodePurpose; code: string; nowMs: number },
): Promise<SpendResult> {
  const { userId, purpose, code, nowMs } = input;
  // Claim this guess against the newest live row, selected inside
  // the UPDATE itself (efficiency 133): the route used to read that
  // row first only to name it and check the verdict, a whole extra
  // statement on every spend. The guards ARE the verdict's
  // conditions — unconsumed, under the cap, unexpired — so a code
  // that cannot claim is refused uncompared exactly as before, and
  // a newest expired/exhausted row still shadows an older usable
  // one, because the subquery picks the newest live row and the
  // guards then refuse it. RETURNING carries the hash the guess is
  // compared against and the claimed count.
  const claimed = await db
    .prepare(
      `UPDATE login_codes SET attempts = attempts + 1
        WHERE id = (SELECT id FROM login_codes
                     WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL
                     ORDER BY created_at DESC LIMIT 1)
          AND consumed_at IS NULL AND attempts < ? AND expires_at > ?
        RETURNING id, code_hash, attempts`,
    )
    .bind(userId, purpose, LOGIN_CODE_MAX_ATTEMPTS, nowMs)
    .first<{ id: string; code_hash: string; attempts: number }>();
  if (!claimed) {
    const fresh = await db
      .prepare(
        "SELECT * FROM login_codes WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
      )
      .bind(userId, purpose)
      .first<LoginCodeRow>();
    const freshVerdict = codeVerdict(fresh, nowMs);
    return { ok: false, reason: freshVerdict.usable ? "exhausted" : freshVerdict.reason };
  }
  // The claimed count, from the UPDATE itself — any earlier read
  // would be stale the moment a parallel guess claims first.
  const attempt = claimed.attempts;

  if (!constantTimeEqual(claimed.code_hash, await loginCodeHash(userId, purpose, code))) {
    if (attempt >= LOGIN_CODE_MAX_ATTEMPTS) {
      await db
        .prepare("UPDATE login_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND attempts >= ?")
        .bind(nowMs, claimed.id, LOGIN_CODE_MAX_ATTEMPTS)
        .run()
        .catch(() => {});
    }
    return { ok: false, reason: "mismatch" };
  }

  const spent = await db
    .prepare("UPDATE login_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
    .bind(nowMs, claimed.id)
    .run();
  if ((spent.meta?.rows_written ?? 0) < 1) return { ok: false, reason: "consumed" };
  return { ok: true };
}
