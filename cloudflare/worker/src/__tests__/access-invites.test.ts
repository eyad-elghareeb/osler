import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  ACCESS_OPEN,
  accessPreview,
  claimInviteUse,
  findInviteByCode,
  generateInviteCode,
  googleSignInGate,
  inviteCodeHash,
  inviteVerdict,
  looksLikeInviteCode,
  normalizeInviteCode,
  parseAccessRequest,
  parseAccessSettings,
  parseMintInvite,
  emailRequirementRefusal,
  guestsOpen,
  releaseInviteUse,
  type InviteRow,
} from "../access";

// Invite-only mode is the gate between a private instance and the internet, so
// the parts that decide "may this person in" are tested directly: the code
// shape, the hash the database stores, the verdict on an existing row, and the
// atomic claim that makes the last use of a code belong to exactly one person.

const db = () => (env as any).DB as D1Database;

beforeEach(async () => {
  await db().prepare("DROP TABLE IF EXISTS invites").run();
  await db().prepare("DROP TABLE IF EXISTS invite_uses").run();
  await db().prepare("DROP TABLE IF EXISTS access_requests").run();
  // The migration's own shape, so a column rename breaks this test too.
  await db()
    .prepare(
      `CREATE TABLE invites (
        id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_hint TEXT NOT NULL,
        cohort_id TEXT NOT NULL DEFAULT 'default', note TEXT, max_uses INTEGER NOT NULL DEFAULT 1,
        uses INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, revoked_at INTEGER,
        created_by TEXT, created_at INTEGER NOT NULL)`,
    )
    .run();
});

function row(overrides: Partial<InviteRow> = {}): InviteRow {
  return {
    id: "inv-1",
    code_hash: "hash",
    code_hint: "ABCD",
    cohort_id: "default",
    note: null,
    max_uses: 1,
    uses: 0,
    expires_at: null,
    revoked_at: null,
    created_by: "admin-1",
    created_at: 1_000,
    ...overrides,
  };
}

describe("access settings", () => {
  it("is open unless the config literally says invite", () => {
    expect(parseAccessSettings(undefined).mode).toBe("open");
    expect(parseAccessSettings({}).mode).toBe("open");
    expect(parseAccessSettings({ mode: "Invite" }).mode).toBe("invite");
    // A typo must not silently lock a running instance's door.
    expect(parseAccessSettings({ mode: "invite-only" }).mode).toBe("open");
    expect(parseAccessSettings({ mode: true }).mode).toBe("open");
  });

  it("closes guests and opens requests only in invite mode", () => {
    const invite = parseAccessSettings({ mode: "invite" });
    expect(invite.guestsAllowed).toBe(false);
    expect(invite.requestsOpen).toBe(true);
    expect(parseAccessSettings({ mode: "invite", allowGuests: true }).guestsAllowed).toBe(true);
    expect(parseAccessSettings({ mode: "invite", requestsOpen: false }).requestsOpen).toBe(false);
    expect(ACCESS_OPEN.guestsAllowed).toBe(true);
    expect(ACCESS_OPEN.requestsOpen).toBe(false);
  });
});

describe("invite codes", () => {
  it("mints a grouped code from the unambiguous alphabet", () => {
    const code = generateInviteCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(code).not.toMatch(/[ILOU]/);
  });

  it("never repeats a code across mints", () => {
    const codes = new Set(Array.from({ length: 200 }, () => generateInviteCode()));
    expect(codes.size).toBe(200);
  });

  it("normalizes what a person retypes off a screen", () => {
    expect(normalizeInviteCode(" abcd-efgh ")).toBe("ABCDEFGH");
    // Crockford folding: i/l read as 1, o as 0.
    expect(normalizeInviteCode("iIlLoO")).toBe("111100");
    expect(looksLikeInviteCode("ABCD-EFGH-JKMN-PQRS")).toBe(true);
    expect(looksLikeInviteCode("ABCD-EFGH")).toBe(false);
    expect(looksLikeInviteCode(undefined)).toBe(false);
  });

  it("hashes the normalized code, so dashes and case do not change the key", async () => {
    const a = await inviteCodeHash("ABCD-EFGH-JKMN-PQRS");
    const b = await inviteCodeHash("abcd efgh jkmn pqrs");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await inviteCodeHash("ABCD-EFGH-JKMN-PQRT")).not.toBe(a);
  });
});

describe("invite verdict", () => {
  const now = 10_000;

  it("accepts a live invite", () => {
    expect(inviteVerdict(row(), now)).toEqual({ usable: true, invite: row() });
  });

  it("names why a code cannot be used, because the answers differ", () => {
    expect(inviteVerdict(null, now)).toEqual({ usable: false, reason: "missing" });
    expect(inviteVerdict(row({ revoked_at: 5 }), now)).toEqual({ usable: false, reason: "revoked" });
    expect(inviteVerdict(row({ expires_at: now }), now)).toEqual({ usable: false, reason: "expired" });
    expect(inviteVerdict(row({ uses: 1 }), now)).toEqual({ usable: false, reason: "used" });
  });
});

describe("claiming a use", () => {
  async function insert(overrides: Partial<InviteRow> = {}) {
    const invite = row(overrides);
    await db()
      .prepare("INSERT INTO invites (id, code_hash, code_hint, cohort_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(invite.id, invite.code_hash, invite.code_hint, invite.cohort_id, invite.note, invite.max_uses, invite.uses, invite.expires_at, invite.revoked_at, invite.created_by, invite.created_at)
      .run();
    return invite;
  }

  it("takes the only use of a single-use invite exactly once", async () => {
    const invite = await insert();
    expect(await claimInviteUse(db(), invite.id, 20_000)).toBe(true);
    // The second caller matched no row: the WHERE clause is the check.
    expect(await claimInviteUse(db(), invite.id, 20_000)).toBe(false);
  });

  it("counts uses up to max_uses", async () => {
    const invite = await insert({ max_uses: 2 });
    expect(await claimInviteUse(db(), invite.id, 20_000)).toBe(true);
    expect(await claimInviteUse(db(), invite.id, 20_000)).toBe(true);
    expect(await claimInviteUse(db(), invite.id, 20_000)).toBe(false);
  });

  it("refuses a revoked or expired invite", async () => {
    const revoked = await insert({ id: "inv-r", code_hash: "h1", revoked_at: 1 });
    const expired = await insert({ id: "inv-e", code_hash: "h2", expires_at: 15_000 });
    expect(await claimInviteUse(db(), revoked.id, 20_000)).toBe(false);
    expect(await claimInviteUse(db(), expired.id, 20_000)).toBe(false);
  });

  it("gives a use back when the account could not be created", async () => {
    const invite = await insert();
    await claimInviteUse(db(), invite.id, 20_000);
    await releaseInviteUse(db(), invite.id);
    // A duplicate username must not cost the invite its only use.
    expect(await claimInviteUse(db(), invite.id, 20_000)).toBe(true);
  });

  it("finds an invite by the code a person types", async () => {
    const code = generateInviteCode();
    await insert({ id: "inv-code", code_hash: await inviteCodeHash(code) });
    const found = await findInviteByCode(db(), code.toLowerCase().replace(/-/g, " "));
    expect(found?.id).toBe("inv-code");
    expect(await findInviteByCode(db(), "AAAA-AAAA-AAAA-AAAA")).toBeNull();
    expect(await findInviteByCode(db(), "nonsense")).toBeNull();
  });
});

describe("mint and request input", () => {
  const now = 1_700_000_000_000;

  it("defaults a mint to one use in the default cohort", () => {
    expect(parseMintInvite({}, now)).toEqual({ ok: true, value: { cohortId: "default", semesterId: null, note: null, maxUses: 1, expiresAt: null } });
  });

  it("carries the cohort and the expiry", () => {
    const parsed = parseMintInvite({ cohortId: " year-2 ", semesterId: " year-2-s9 ", maxUses: "5", expiresInDays: 2, note: "  hello  " }, now);
    expect(parsed.ok && parsed.value).toEqual({ cohortId: "year-2", semesterId: "year-2-s9", note: "hello", maxUses: 5, expiresAt: now + 2 * 86_400_000 });
  });

  it("refuses values an admin can fix", () => {
    for (const body of [{ cohortId: "" }, { cohortId: "x".repeat(81) }, { maxUses: 0 }, { maxUses: 501 }, { expiresInDays: 0 }, { expiresInDays: 400 }, { note: 5 }]) {
      expect(parseMintInvite(body, now).ok).toBe(false);
    }
  });

  it("bounds a public access request", () => {
    expect(parseAccessRequest({ name: "  Eyad ", email: " A@B.CO ", note: "x".repeat(500) })).toEqual({
      ok: true,
      value: { name: "Eyad", email: "a@b.co", note: "x".repeat(500) },
    });
    // Round 71: over-long/non-string name or note refuses, never clips/drops.
    expect(parseAccessRequest({ name: "x".repeat(81), email: "a@b.co" }).ok).toBe(false);
    expect(parseAccessRequest({ name: "A", email: "a@b.co", note: "x".repeat(501) }).ok).toBe(false);
    expect(parseAccessRequest({ name: "A", email: "a@b.co", note: 5 }).ok).toBe(false);
    expect(parseAccessRequest({ name: "", email: "a@b.co" }).ok).toBe(false);
    expect(parseAccessRequest({ name: "A", email: "not-an-email" }).ok).toBe(false);
    expect(parseAccessRequest({ name: "A", email: "a@b" }).ok).toBe(false);
  });
});

describe("the Google path", () => {
  const now = 10_000;
  const inviteMode = { mode: "invite" as const, guestsAllowed: false, requestsOpen: true, emailRequired: false };

  it("lets an existing account sign in without a code", () => {
    // The gate is on creation. Someone already inside keeps signing in.
    expect(googleSignInGate({ settings: inviteMode, accountExists: true, parkedInvite: null, nowMs: now })).toEqual({ action: "proceed", invite: null });
  });

  it("lets anyone in when the instance is open", () => {
    expect(googleSignInGate({ settings: ACCESS_OPEN, accountExists: false, parkedInvite: null, nowMs: now })).toEqual({ action: "proceed", invite: null });
  });

  it("refuses to create an account with no parked invite", () => {
    expect(googleSignInGate({ settings: inviteMode, accountExists: false, parkedInvite: null, nowMs: now })).toEqual({ action: "refuse", reason: "invite_required" });
  });

  it("separates a link with no code from a code that stopped working", () => {
    const parked = row({ uses: 1 });
    expect(googleSignInGate({ settings: inviteMode, accountExists: false, parkedInvite: parked, nowMs: now })).toEqual({ action: "refuse", reason: "invite_unusable" });
  });

  it("honours a parked invite in open mode instead of enrolling in default", () => {
    const parked = row({ cohort_id: "test-batch-61", semester_id: "test61-s10" });
    expect(googleSignInGate({ settings: ACCESS_OPEN, accountExists: false, parkedInvite: parked, nowMs: now })).toEqual({ action: "proceed", invite: parked });
    // A supplied code that stopped working refuses; it never falls back to
    // a default-batch account the person was not invited into.
    const spent = row({ uses: 1 });
    expect(googleSignInGate({ settings: ACCESS_OPEN, accountExists: false, parkedInvite: spent, nowMs: now })).toEqual({ action: "refuse", reason: "invite_unusable" });
    // An existing account never spends the parked invite.
    expect(googleSignInGate({ settings: ACCESS_OPEN, accountExists: true, parkedInvite: parked, nowMs: now })).toEqual({ action: "proceed", invite: null });
  });

  it("hands back the invite to spend when it is still good", () => {
    const parked = row({ cohort_id: "year-2" });
    expect(googleSignInGate({ settings: inviteMode, accountExists: false, parkedInvite: parked, nowMs: now })).toEqual({ action: "proceed", invite: parked });
  });
});

describe("requiring an email address", () => {
  // Off by default: every instance today registers username-only, and an
  // option that changes that without being set would be a behaviour change,
  // not a setting.
  it("is off unless the config says the literal true", () => {
    expect(parseAccessSettings({}).emailRequired).toBe(false);
    expect(ACCESS_OPEN.emailRequired).toBe(false);
    expect(parseAccessSettings({ requireEmail: "true" }).emailRequired).toBe(false);
    expect(parseAccessSettings({ requireEmail: 1 }).emailRequired).toBe(false);
    expect(parseAccessSettings({ requireEmail: true }).emailRequired).toBe(true);
    // Independent of the mode: it is a statement about accounts, not invites.
    expect(parseAccessSettings({ mode: "open", requireEmail: true }).emailRequired).toBe(true);
  });

  it("refuses a registration with no address, and only then", () => {
    expect(emailRequirementRefusal(parseAccessSettings({}), null)).toBeNull();
    expect(emailRequirementRefusal(parseAccessSettings({ requireEmail: true }), null)?.code).toBe("email_required");
    expect(emailRequirementRefusal(parseAccessSettings({ requireEmail: true }), "   ")?.code).toBe("email_required");
    expect(emailRequirementRefusal(parseAccessSettings({ requireEmail: true }), "a@b.co")).toBeNull();
  });

  it("closes the anonymous tier, and allowGuests cannot reopen it", () => {
    expect(guestsOpen(ACCESS_OPEN)).toBe(true);
    expect(guestsOpen(parseAccessSettings({ requireEmail: true }))).toBe(false);
    expect(guestsOpen(parseAccessSettings({ mode: "invite", allowGuests: true, requireEmail: true }))).toBe(false);
  });

  it("says so in the dry run before it is turned on", () => {
    const preview = accessPreview({ settings: parseAccessSettings({ requireEmail: true }), activeInvites: 0, pendingRequests: 0, registeredUsers: 3 });
    expect(preview.warnings).toEqual(["guests_closed_email_required"]);
  });
});

describe("the dry run", () => {
  // Codes, not sentences: the admin panel is translated, and English prose from
  // the worker showed up verbatim inside the Arabic screen.
  it("names the warnings that matter and carries the counts", () => {
    const preview = accessPreview({ settings: { mode: "invite", guestsAllowed: false, requestsOpen: true, emailRequired: false }, activeInvites: 0, pendingRequests: 2, registeredUsers: 41 });
    expect(preview.mode).toBe("invite");
    expect(preview.warnings).toEqual(["no_usable_invites", "guests_closed"]);
    expect(preview.counts).toEqual({ activeInvites: 0, pendingRequests: 2, registeredUsers: 41 });
  });

  it("has nothing to warn about on an open instance", () => {
    const preview = accessPreview({ settings: ACCESS_OPEN, activeInvites: 0, pendingRequests: 0, registeredUsers: 1 });
    expect(preview.warnings).toEqual([]);
    expect(preview.counts.registeredUsers).toBe(1);
  });

  it("drops the guest warning when guests are allowed", () => {
    const preview = accessPreview({ settings: { mode: "invite", guestsAllowed: true, requestsOpen: true, emailRequired: false }, activeInvites: 3, pendingRequests: 0, registeredUsers: 5 });
    expect(preview.warnings).toEqual([]);
  });
});
