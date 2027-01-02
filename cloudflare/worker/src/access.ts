// ---------------------------------------------------------------------------
// Invite-only mode.
//
// Registration is open by default: POST /v1/auth/register is rate-limited and
// email-verified, but anyone who finds the instance can create an account, and
// so can the Google path. A private instance — one school, one cohort, one
// tutor's students — needs the door to open only for people who were given a
// key.
//
// An invite is a code that carries a cohort. It is stored as a hash: the
// plaintext exists only in the response to the admin who minted it, so a
// database read cannot hand someone a working key. Codes are 80 bits of
// randomness (16 characters from a 32-symbol alphabet), which is why a plain
// SHA-256 is enough — there is nothing to guess.
//
// The gate is deliberately one-way: turning invite mode ON never touches an
// existing account. It only changes what happens to someone who is not one yet,
// which is why the risk the roadmap names (locking an instance out) shows up as
// "no active invites, so nobody can join" and not as a lockout of the people
// already inside.
// ---------------------------------------------------------------------------

import { validDisplayName } from "./request-helpers";

/** The instance's access settings, resolved from `worker.access` in the config. */
export interface AccessSettings {
  mode: "open" | "invite";
  /** Guest credentials grant content access without an account, so in invite
   *  mode they are off unless an operator deliberately turns them back on. */
  guestsAllowed: boolean;
  /** Whether the sign-in screen offers "request access" to a visitor with no
   *  invite. Off means the instance does not advertise itself at all. */
  requestsOpen: boolean;
  /** Whether an account may be created without an email address. Off by
   *  default, which is how every instance behaves today: registration is
   *  username-only unless the person types an address. Turning it on refuses
   *  account creation with no address instead of minting one that can never
   *  receive a reset link or prove ownership. */
  emailRequired: boolean;
  /** How long a guest credential may keep renewing itself, in days, on an
   *  instance that has closed its anonymous tier. Null means the default.
   *
   *  This is the one lever between "the mode switch broke every device
   *  mid-term" and "a shared link reads for ever". A renewal is what keeps a
   *  device that is already inside working after invite mode goes on; without
   *  a bound, a credential that anyone can renew is not a device at all, it is
   *  a permanent key, and the only revocation left is bumping `guestEpoch`.
   *  The chain is bounded here instead: the age of the FIRST credential travels
   *  in every renewal, so a chain cannot outlive this many days. */
  guestRenewalDays: number | null;
}

/**
 * Read `worker.access` from the instance config.
 *
 * Only the literal `"invite"` turns the gate on. Every other value — missing,
 * misspelled, a boolean someone typed by hand — leaves the instance open,
 * because that is the behaviour it has today and a typo must not silently lock
 * the door on a running instance.
 */
export function parseAccessSettings(raw: unknown): AccessSettings {
  const value = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const mode = typeof value.mode === "string" && value.mode.trim().toLowerCase() === "invite" ? "invite" : "open";
  return {
    mode,
    guestsAllowed: mode === "invite" ? value.allowGuests === true : true,
    requestsOpen: mode === "invite" ? value.requestsOpen !== false : false,
    // Literal `true` and nothing else, for the same reason as `mode`: a typo
    // or a string someone typed by hand must not change who can join. Unlike
    // the two above this key is independent of the mode — requiring an address
    // is a statement about accounts, not about invites, and an instance can
    // want it while registration is still open.
    emailRequired: value.requireEmail === true,
    // A whole number of days, or nothing. A typo reads as the default rather
    // than as "off", because "off" here would be the unbounded behaviour.
    guestRenewalDays: (() => {
      const n = typeof value.guestRenewalDays === "number" ? value.guestRenewalDays : Number(value.guestRenewalDays);
      if (!Number.isFinite(n) || n <= 0) return null;
      return Math.min(Math.floor(n), MAX_GUEST_RENEWAL_DAYS);
    })(),
  };
}

export const ACCESS_OPEN: AccessSettings = { mode: "open", guestsAllowed: true, requestsOpen: false, emailRequired: false, guestRenewalDays: null };

/** A renewal chain may not outlive this many days unless an operator says
 *  otherwise. Long enough that a student who joined in September still reads
 *  in March; short enough that a link someone pasted into a group chat stops
 *  being a key. */
export const DEFAULT_GUEST_RENEWAL_DAYS = 180;
export const MAX_GUEST_RENEWAL_DAYS = 3_650;

/**
 * The write-side twin of parseAccessSettings, for the two config doors
 * (admin PUT /v1/admin/config and MCP update_config). The read side stays
 * lenient for configs stored before this check — a typo there must not lock
 * a running instance — but a save that names a mode/flag the reader would
 * read as something else must refuse where the admin can fix it:
 * mode "invite-only" saved cleanly and left registration OPEN,
 * allowGuests/requireEmail "true" saved and stayed off, requestsOpen
 * "false" saved and stayed open, and guestRenewalDays garbage/0/fractional
 * read as the 180-day default or a floored/clamped chain. Absent/null
 * keeps each default.
 */
export function validateAccessConfig(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["worker.access must be an object"] };
  }
  const access = raw as Record<string, unknown>;
  const errors: string[] = [];
  if (access.mode !== undefined && access.mode !== null) {
    const mode = typeof access.mode === "string" ? access.mode.trim().toLowerCase() : "";
    if (mode !== "open" && mode !== "invite") {
      errors.push('worker.access.mode must be "open" or "invite"');
    }
  }
  for (const field of ["allowGuests", "requestsOpen", "requireEmail"] as const) {
    if (access[field] !== undefined && access[field] !== null && typeof access[field] !== "boolean") {
      errors.push(`worker.access.${field} must be true or false`);
    }
  }
  const days = access.guestRenewalDays;
  if (
    days !== undefined && days !== null &&
    (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1 || days > MAX_GUEST_RENEWAL_DAYS)
  ) {
    errors.push(`worker.access.guestRenewalDays must be a whole number of days between 1 and ${MAX_GUEST_RENEWAL_DAYS}, or null for the default`);
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

/**
 * The age at which a guest renewal chain stops, or null when it does not.
 *
 * Only an instance that has CLOSED its anonymous tier bounds the chain: that is
 * the case where a renewal is a deliberate exception for devices already
 * inside, and the case where "forever" is a hole rather than a feature. An open
 * instance keeps exactly the renewal behaviour it has always had.
 */
export function guestRenewalCapMs(settings: AccessSettings): number | null {
  if (settings.mode !== "invite" || settings.guestsAllowed) return null;
  const days = settings.guestRenewalDays ?? DEFAULT_GUEST_RENEWAL_DAYS;
  return days * 86_400_000;
}

/* ──────────────────────────── the email requirement ─────────────────────── */

/** What a refusal says when an account would be created with no address. One
 *  sentence, shown as-is: the person reading it is the person signing up, and
 *  they need to know what to do, not which config key refused them. */
export const EMAIL_REQUIRED_MESSAGE = "An email address is required to create an account on this instance";

/** What a guest is told when the instance requires an address. It is not the
 *  invite-only sentence: nothing here is invite-only, and telling someone to
 *  ask for an invite they do not need would send them to the wrong form. */
export const EMAIL_REQUIRED_GUEST_MESSAGE = "This instance requires an email address to read content. Sign in or create an account to continue.";

/**
 * The refusal for a registration that arrives with no address, or null when it
 * may proceed.
 *
 * Kept here rather than inline in the handler so the rule has one shape that a
 * test can drive, and so the handler cannot drift into checking it in one
 * place and forgetting another.
 */
export function emailRequirementRefusal(settings: AccessSettings, email: string | null | undefined): { error: string; code: "email_required" } | null {
  if (!settings.emailRequired) return null;
  const address = typeof email === "string" ? email.trim() : "";
  if (address) return null;
  return { error: EMAIL_REQUIRED_MESSAGE, code: "email_required" };
}

/**
 * Whether anonymous guest credentials may be minted at all.
 *
 * Two things close them: invite mode unless the operator turned guests back on,
 * and an email requirement — a guest credential is an identity with no address
 * and no account, so an instance that insists on an address for accounts
 * cannot also hand out an address-less way in. Renewals are not affected; see
 * the guest routes, which let a device already inside keep working until its
 * credential lapses rather than breaking it mid-term.
 */
export function guestsOpen(settings: AccessSettings): boolean {
  return settings.guestsAllowed && !settings.emailRequired;
}

/* ────────────────────────────── invite codes ────────────────────────────── */

/** Crockford's base32 without I, L, O and U: no letter looks like a digit and
 *  nobody spells an invite wrong on the phone. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_GROUPS = 4;
const CODE_GROUP_LEN = 4;
export const INVITE_CODE_LENGTH = CODE_GROUPS * CODE_GROUP_LEN;

/** A fresh code, grouped as XXXX-XXXX-XXXX-XXXX. 80 bits of randomness. */
export function generateInviteCode(randomBytes?: Uint8Array): string {
  const bytes = randomBytes ?? crypto.getRandomValues(new Uint8Array(INVITE_CODE_LENGTH));
  let out = "";
  for (let i = 0; i < INVITE_CODE_LENGTH; i += 1) {
    out += ALPHABET[bytes[i] % ALPHABET.length];
    if ((i + 1) % CODE_GROUP_LEN === 0 && i + 1 < INVITE_CODE_LENGTH) out += "-";
  }
  return out;
}

/**
 * What a typed or pasted code becomes before hashing: upper case, no dashes or
 * spaces, and the letters Crockford maps (`i`/`l` → 1, `o` → 0) folded, so a
 * code read off a screen and retyped still works.
 */
export function normalizeInviteCode(input: unknown): string {
  if (typeof input !== "string") return "";
  return input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
}

/** True when the input has the shape of a code (not that one exists). */
export function looksLikeInviteCode(input: unknown): boolean {
  return normalizeInviteCode(input).length === INVITE_CODE_LENGTH;
}

/** SHA-256 of the normalized code, hex. What the database stores. */
export async function inviteCodeHash(code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalizeInviteCode(code)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ─────────────────────────────── invites ────────────────────────────────── */

export interface InviteRow {
  id: string;
  code_hash: string;
  /** Last four characters, so an admin can match a code they sent to a row
   *  without the database ever holding the whole thing. */
  code_hint: string;
  cohort_id: string;
  /** The semester enrolment lands in, or null for the whole batch. Added by
   *  migration 0051; a row read before it simply has no such field. */
  semester_id?: string | null;
  note: string | null;
  max_uses: number;
  uses: number;
  expires_at: number | null;
  revoked_at: number | null;
  created_by: string | null;
  created_at: number;
}

export type InviteVerdict = { usable: true; invite: InviteRow } | { usable: false; reason: "missing" | "revoked" | "expired" | "used" };

/**
 * Whether an invite row can still be redeemed, and why not when it cannot. The
 * reasons are distinct because the person holding the code needs to know which
 * conversation to have: "used up" and "expired" are different answers.
 */
export function inviteVerdict(row: InviteRow | null, nowMs: number): InviteVerdict {
  if (!row) return { usable: false, reason: "missing" };
  if (row.revoked_at) return { usable: false, reason: "revoked" };
  if (row.expires_at !== null && row.expires_at <= nowMs) return { usable: false, reason: "expired" };
  if (row.uses >= row.max_uses) return { usable: false, reason: "used" };
  return { usable: true, invite: row };
}

/** The message a refused registration gets. One sentence, no oracle: it says
 *  the code cannot be used and never says whether it exists. */
export const INVITE_REFUSED_MESSAGE = "This invite code is not valid. Ask the person who invited you for a new one.";

export async function findInviteByCode(db: D1Database, code: string): Promise<InviteRow | null> {
  if (!looksLikeInviteCode(code)) return null;
  const hash = await inviteCodeHash(code);
  return db.prepare("SELECT * FROM invites WHERE code_hash = ?").bind(hash).first<InviteRow>();
}

/**
 * Take one use of an invite, atomically.
 *
 * The WHERE clause is the check: two registrations racing for the last use of
 * the same code cannot both see `uses < max_uses` and both write, because D1
 * applies them in order and the second UPDATE matches no row. A claim that
 * returns false means the caller must not create the account.
 */
export async function claimInviteUse(db: D1Database, inviteId: string, nowMs: number): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE invites SET uses = uses + 1 WHERE id = ? AND revoked_at IS NULL AND uses < max_uses AND (expires_at IS NULL OR expires_at > ?)",
    )
    .bind(inviteId, nowMs)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Give a claimed use back, for the case the claim was taken and the account
 * then failed to insert (a duplicate username, say). A lost use on a
 * single-use invite is a person who cannot join, so it is always released.
 */
export async function releaseInviteUse(db: D1Database, inviteId: string): Promise<void> {
  await db.prepare("UPDATE invites SET uses = CASE WHEN uses > 0 THEN uses - 1 ELSE 0 END WHERE id = ?").bind(inviteId).run();
}

/* ──────────────────────────── the Google path ──────────────────────────── */

export type GoogleGateDecision =
  | { action: "proceed"; invite: InviteRow | null }
  | { action: "refuse"; reason: "invite_required" | "invite_unusable" };

/**
 * Whether a Google sign-in may create an account.
 *
 * An existing account never touches the gate. A new account in invite mode
 * needs the use the start route parked on the OAuth state row; in open mode
 * a parked invite is still honoured (it decides the batch and semester),
 * and a parked code that went unusable refuses instead of enrolling the
 * person somewhere they were not invited to.
 */
export function googleSignInGate(input: {
  settings: AccessSettings;
  accountExists: boolean;
  parkedInvite: InviteRow | null;
  nowMs: number;
}): GoogleGateDecision {
  // An existing account never spends an invite, in either mode.
  if (input.accountExists) return { action: "proceed", invite: null };
  // A parked invite is honoured in OPEN mode too: the code names the batch
  // (and semester) the new account lands in, and silently ignoring a code
  // someone was handed enrols them in the default batch instead. A parked
  // code that has gone unusable refuses rather than enrolling elsewhere.
  if (input.parkedInvite) {
    const verdict = inviteVerdict(input.parkedInvite, input.nowMs);
    if (!verdict.usable) return { action: "refuse", reason: "invite_unusable" };
    return { action: "proceed", invite: verdict.invite };
  }
  if (input.settings.mode === "invite") return { action: "refuse", reason: "invite_required" };
  return { action: "proceed", invite: null };
}

/* ───────────────────────────── input shapes ─────────────────────────────── */

export interface MintInviteInput {
  cohortId: string;
  semesterId: string | null;
  note: string | null;
  maxUses: number;
  expiresAt: number | null;
}

export const MAX_INVITE_USES = 500;
export const MAX_INVITE_DAYS = 365;

/**
 * Validate a mint request. Returns the value or the sentence to show, because
 * every refusal here is something an admin typed and can fix.
 */
export function parseMintInvite(body: unknown, nowMs: number): { ok: true; value: MintInviteInput } | { ok: false; error: string } {
  const raw = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;

  const cohortRaw = raw.cohortId === undefined || raw.cohortId === null ? "default" : raw.cohortId;
  if (typeof cohortRaw !== "string") return { ok: false, error: "cohortId must be a string" };
  const cohortId = cohortRaw.trim();
  if (!cohortId || cohortId.length > 80) return { ok: false, error: "cohortId must contain 1-80 characters" };

  let semesterId: string | null = null;
  if (raw.semesterId !== undefined && raw.semesterId !== null && raw.semesterId !== "") {
    if (typeof raw.semesterId !== "string") return { ok: false, error: "semesterId must be a string" };
    semesterId = raw.semesterId.trim();
    if (!semesterId || semesterId.length > 63) return { ok: false, error: "semesterId must contain 1-63 characters" };
  }

  let note: string | null = null;
  if (raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== "string") return { ok: false, error: "note must be a string" };
    // Refused, never clipped: a note cut at 200 chars is a different
    // instruction than the admin wrote, stored answering ok.
    if (raw.note.trim().length > 200) return { ok: false, error: "note must be at most 200 characters" };
    note = raw.note.trim() || null;
  }

  // A count of uses and a count of days are whole numbers. Number()
  // coercion read `true` as one use / one day and Math.floor read
  // 2.9 uses as 2, so the minted invite was not the one asked for.
  // Numeric strings stay (the panel has always been able to send
  // "5"); every other present spelling refuses.
  const whole = (value: unknown): number =>
    typeof value === "number" || typeof value === "string" ? Number(value) : NaN;

  let maxUses = 1;
  if (raw.maxUses !== undefined && raw.maxUses !== null) {
    const n = whole(raw.maxUses);
    if (!Number.isInteger(n) || n < 1 || n > MAX_INVITE_USES) return { ok: false, error: `maxUses must be between 1 and ${MAX_INVITE_USES}` };
    maxUses = n;
  }

  let expiresAt: number | null = null;
  if (raw.expiresInDays !== undefined && raw.expiresInDays !== null) {
    const n = whole(raw.expiresInDays);
    if (!Number.isInteger(n) || n < 1 || n > MAX_INVITE_DAYS) return { ok: false, error: `expiresInDays must be between 1 and ${MAX_INVITE_DAYS}` };
    expiresAt = nowMs + n * 86_400_000;
  }

  return { ok: true, value: { cohortId, semesterId, note, maxUses, expiresAt } };
}

export interface AccessRequestInput {
  name: string;
  email: string;
  note: string | null;
}

/** Validate a public "request access" submission. Nothing here can be trusted,
 *  so every field is bounded before it is stored. */
export function parseAccessRequest(body: unknown): { ok: true; value: AccessRequestInput } | { ok: false; error: string } {
  const raw = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  // Present-but-invalid refuses, never clips or drops (rounds 62-70): a
  // name cut at 80 files the request under a name nobody typed, and a
  // note cut at 500 (or dropped when non-string) loses the end of the
  // one message the admin decides on. The login form caps both fields.
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";
  if (!validDisplayName(name)) return { ok: false, error: "A name is required (max 80 characters)" };
  if (raw.note !== undefined && raw.note !== null && typeof raw.note !== "string") {
    return { ok: false, error: "The note must be text" };
  }
  const note = typeof raw.note === "string" ? raw.note.trim() || null : null;
  if (note && note.length > 500) return { ok: false, error: "The note is too long (max 500 characters)" };
  // One @, a dot after it, no whitespace: the same shape the register path
  // accepts, checked here without importing the auth helpers.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return { ok: false, error: "A valid email address is required" };
  return { ok: true, value: { name, email, note } };
}

/**
 * The dry run an operator runs before turning the mode on: what invite-only
 * would mean for this instance right now. It changes nothing.
 *
 * It returns CODES, not sentences. The admin UI is translated, and English
 * prose baked in the worker showed up verbatim inside the Arabic panel; the
 * counts travel with the codes so the screen can write the sentence in the
 * reader's language.
 */
export type AccessWarning = "no_usable_invites" | "guests_closed" | "guests_closed_email_required";

export interface AccessPreview {
  mode: AccessSettings["mode"];
  counts: { activeInvites: number; pendingRequests: number; registeredUsers: number };
  warnings: AccessWarning[];
}

export function accessPreview(input: {
  settings: AccessSettings;
  activeInvites: number;
  pendingRequests: number;
  registeredUsers: number;
}): AccessPreview {
  const warnings: AccessWarning[] = [];
  if (input.settings.mode === "invite") {
    if (input.activeInvites === 0) warnings.push("no_usable_invites");
    if (!input.settings.guestsAllowed) warnings.push("guests_closed");
  }
  // Independent of the mode: an email requirement closes the anonymous tier
  // wherever it is on, and an operator about to turn it on should meet that
  // consequence here rather than discover it when a student cannot read a pack.
  if (input.settings.emailRequired && input.settings.guestsAllowed) warnings.push("guests_closed_email_required");
  return {
    mode: input.settings.mode,
    counts: {
      activeInvites: input.activeInvites,
      pendingRequests: input.pendingRequests,
      registeredUsers: input.registeredUsers,
    },
    warnings,
  };
}
