/**
 * Efficiency round 114: four paths paid sequential D1 statements
 * where fewer carry the answer.
 *
 * 1. The Google username probe asked "taken?" once per candidate,
 *    sequentially, up to fifty statements for a common local part.
 *    Candidates are now checked ten at a time in one IN (…) statement:
 *    no/shallow collisions answer in 1 (three collisions were 4),
 *    twenty-five collisions in 3 (was 26), all fifty taken in 5
 *    (was 50) before the same fallback.
 * 2. The email-verify confirm read its token and then the account's
 *    current address — one LEFT JOIN now (2 → 1), same refusals.
 * 3. A profile save updated the user row and then re-read it for the
 *    account payload — UPDATE … RETURNING now (2 → 1).
 * 4. An entitlement extend (retried admin action, replayed payment
 *    webhook) read the live row and then updated it by id — one
 *    UPDATE … RETURNING by identity now (2 → 1). A brand-new grant
 *    still costs 2 (extend miss + guarded insert, as read + insert
 *    did), and a different scope is still a different purchase.
 *
 * Counted at the D1 boundary against a real D1.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { availableGoogleUsername, readEmailVerifyToken, updateAccountProfile } from "../auth-lookups";
import { grantEntitlement } from "../entitlements";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    return (env.DB as any).prepare(sql);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

const NOW = 1_000_000;

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of ["email_verify_tokens", "entitlements", "users"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE, email TEXT, display_name TEXT, email_verified_at INTEGER, updated_at INTEGER, has_password INTEGER NOT NULL DEFAULT 0, password_hash TEXT, password_salt TEXT)").run();
  await db.prepare("CREATE TABLE email_verify_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, email TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL)").run();
  await db.prepare(`CREATE TABLE entitlements (
    id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
    kind TEXT NOT NULL, item_key TEXT NOT NULL, cohort_id TEXT, semester_id TEXT,
    source TEXT NOT NULL DEFAULT 'manual', note TEXT, granted_by TEXT,
    granted_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT)`).run();
  await db.prepare("CREATE UNIQUE INDEX entitlements_live_unique ON entitlements(subject_type, subject_id, kind, item_key, COALESCE(cohort_id, ''), COALESCE(semester_id, '')) WHERE revoked_at IS NULL").run();

  const users: Array<[string, string, string | null]> = [
    ["eff114-a", "taken", "a@example.com"],
    ["eff114-b", "taken-1", "b@example.com"],
    // Stored upper-case: the probe is case-insensitive, as before.
    ["eff114-c", "TAKEN-2", "c@example.com"],
    ["eff114-d", "profile-user", "old@example.com"],
    ["eff114-e", "other-user", "other@example.com"],
  ];
  // Twenty-five deep collisions and a fully-taken candidate list.
  for (let n = 0; n < 25; n += 1) users.push([`eff114-deep-${n}`, n ? `deep-${n}` : "deep", null]);
  for (let n = 0; n < 50; n += 1) users.push([`eff114-full-${n}`, n ? `full-${n}` : "full", null]);
  for (let start = 0; start < users.length; start += 20) {
    const chunk = users.slice(start, start + 20);
    await db.prepare(
      `INSERT INTO users (id, username, email, display_name) VALUES ${chunk.map(() => "(?, ?, ?, 'X')").join(", ")}`,
    ).bind(...chunk.flat()).run();
  }

  await db.prepare(
    `INSERT INTO email_verify_tokens (id, user_id, token_hash, email, expires_at, used_at, created_at) VALUES
     ('vt-live', 'eff114-a', 'hash-live', 'a@example.com', ?, NULL, 1),
     ('vt-moved', 'eff114-a', 'hash-moved', 'gone@example.com', ?, NULL, 1),
     ('vt-orphan', 'eff114-gone', 'hash-orphan', 'orphan@example.com', ?, NULL, 1),
     ('vt-spent', 'eff114-a', 'hash-spent', 'a@example.com', ?, 5, 1),
     ('vt-old', 'eff114-a', 'hash-old', 'a@example.com', ?, NULL, 1)`,
  ).bind(NOW + 60_000, NOW + 60_000, NOW + 60_000, NOW + 60_000, NOW - 1).run();

  await db.prepare(
    `INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, cohort_id, semester_id, granted_at, expires_at, revoked_at) VALUES
     ('ent-c1', 'user', 'eff114-a', 'plan', 'pro', 'c1', NULL, 1, ?, NULL),
     ('ent-revoked', 'user', 'eff114-b', 'plan', 'pro', NULL, NULL, 1, ?, 9)`,
  ).bind(NOW + 1000, NOW + 1000).run();
});

describe("google username probe fold", () => {
  it("no collision answers the seed in one statement, as before", async () => {
    seen.length = 0;
    expect(await availableGoogleUsername(countingDb, "fresh@example.com", () => "fallback")).toBe("fresh");
    expect(seen).toHaveLength(1);
  });

  it("three collisions (one stored upper-case) answer in one statement (was four)", async () => {
    seen.length = 0;
    expect(await availableGoogleUsername(countingDb, "taken@example.com", () => "fallback")).toBe("taken-3");
    expect(seen).toHaveLength(1);
  });

  it("twenty-five collisions answer in three statements (was twenty-six)", async () => {
    seen.length = 0;
    expect(await availableGoogleUsername(countingDb, "deep@example.com", () => "fallback")).toBe("deep-25");
    expect(seen).toHaveLength(3);
  });

  it("all fifty taken reaches the same fallback in five statements (was fifty)", async () => {
    seen.length = 0;
    expect(await availableGoogleUsername(countingDb, "full@example.com", () => "fallback")).toBe("fallback");
    expect(seen).toHaveLength(5);
  });
});

describe("email-verify token fold", () => {
  it("token and current address ride one statement (was two)", async () => {
    seen.length = 0;
    const row = await readEmailVerifyToken(countingDb, "hash-live", NOW);
    expect(row).toMatchObject({ id: "vt-live", user_id: "eff114-a", email: "a@example.com", current_email: "a@example.com" });
    expect(seen).toHaveLength(1);
  });

  it("a moved address and a deleted account both answer in one statement", async () => {
    seen.length = 0;
    expect((await readEmailVerifyToken(countingDb, "hash-moved", NOW))?.current_email).toBe("a@example.com");
    expect(seen).toHaveLength(1);
    seen.length = 0;
    expect((await readEmailVerifyToken(countingDb, "hash-orphan", NOW))?.current_email).toBeNull();
    expect(seen).toHaveLength(1);
  });

  it("spent, expired and unknown tokens answer null in one statement each", async () => {
    for (const hash of ["hash-spent", "hash-old", "hash-none"]) {
      seen.length = 0;
      expect(await readEmailVerifyToken(countingDb, hash, NOW)).toBeNull();
      expect(seen).toHaveLength(1);
    }
  });
});

describe("profile save fold", () => {
  it("saves and answers with the fresh row in one statement (was two)", async () => {
    seen.length = 0;
    const fresh = await updateAccountProfile(countingDb, {
      userId: "eff114-d", displayName: "New Name", email: "new@example.com", emailVerifiedAt: null, nowMs: NOW,
      expected: { displayName: "X", email: "old@example.com", emailVerifiedAt: null, updatedAt: null },
    });
    expect(fresh).toMatchObject({ id: "eff114-d", display_name: "New Name", email: "new@example.com", updated_at: NOW });
    expect(seen).toHaveLength(1);
  });

  it("a vanished row answers null, still one statement", async () => {
    seen.length = 0;
    expect(await updateAccountProfile(countingDb, {
      userId: "eff114-gone", displayName: "X", email: null, emailVerifiedAt: null, nowMs: NOW,
      expected: { displayName: "X", email: null, emailVerifiedAt: null, updatedAt: null },
    })).toBeNull();
    expect(seen).toHaveLength(1);
  });
});

describe("entitlement extend fold", () => {
  const grant = (subjectId: string, cohortId: string | null, id: string, expiresAt: number) =>
    grantEntitlement(countingDb,
      { subjectType: "user", subjectId, kind: "plan", itemKey: "pro", cohortId, semesterId: null, note: null, expiresAt },
      { id, actorId: "admin1", nowMs: NOW });

  it("extending the live grant is one statement (was two)", async () => {
    seen.length = 0;
    const extended = await grant("eff114-a", "c1", "ent-new-id", NOW + 2000);
    expect(extended).toEqual({ id: "ent-c1", extended: true });
    expect(seen).toHaveLength(1);
    const row = await (env.DB as any).prepare("SELECT expires_at FROM entitlements WHERE id = 'ent-c1'").first();
    expect(row.expires_at).toBe(NOW + 2000);
  });

  it("the same pack for another cohort is a new grant, two statements as before", async () => {
    seen.length = 0;
    const created = await grant("eff114-a", "c2", "ent-c2", NOW + 3000);
    expect(created).toEqual({ id: "ent-c2", extended: false });
    expect(seen).toHaveLength(2);
    // The c1 purchase was not moved by the c2 grant.
    const row = await (env.DB as any).prepare("SELECT expires_at FROM entitlements WHERE id = 'ent-c1'").first();
    expect(row.expires_at).toBe(NOW + 2000);
  });

  it("a revoked grant is never revived: the regrant is a fresh row", async () => {
    seen.length = 0;
    const created = await grant("eff114-b", null, "ent-b2", NOW + 4000);
    expect(created).toEqual({ id: "ent-b2", extended: false });
    expect(seen).toHaveLength(2);
    const rows = await (env.DB as any)
      .prepare("SELECT id, revoked_at FROM entitlements WHERE subject_id = 'eff114-b' ORDER BY granted_at, id").all();
    expect(rows.results).toEqual([
      { id: "ent-revoked", revoked_at: 9 },
      { id: "ent-b2", revoked_at: null },
    ]);
  });
});
