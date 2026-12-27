/**
 * Efficiency round 112: four sign-in paths paid two sequential
 * statements where one carries the answer.
 *
 * 1. The Google invite gate asked "linked identity?" and then, on a
 *    miss, "email?" — one EXISTS OR EXISTS now.
 * 2. The OAuth callback SELECTed its state row and then DELETEd it —
 *    one DELETE ... RETURNING now, which also spends the state
 *    atomically against a replayed callback.
 * 3. The handoff consume read the ticket and then its user — one
 *    JOIN now, same refusals, ticket still spent only after issuance.
 * 4. A login-code verify stamped the address verified and then
 *    re-read the user — the UPDATE RETURNs the fresh row now, with
 *    the old re-read kept as the failure fallback.
 *
 * Counted at the D1 boundary against a real D1: each path sends 1
 * statement where it sent 2, with the same answers throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { googleAccountExists, markEmailVerified, readHandoffUser, spendOauthState } from "../auth-lookups";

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
  for (const t of ["auth_identities", "oauth_states", "auth_handoffs", "users"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, email TEXT, display_name TEXT, password_hash TEXT, password_salt TEXT, role TEXT, email_verified_at INTEGER, created_at INTEGER, updated_at INTEGER)").run();
  await db.prepare("CREATE TABLE auth_identities (provider TEXT, provider_subject TEXT, user_id TEXT)").run();
  await db.prepare("CREATE TABLE oauth_states (state TEXT PRIMARY KEY, nonce TEXT, return_to TEXT, invite_id TEXT, expires_at INTEGER, created_at INTEGER)").run();
  await db.prepare("CREATE TABLE auth_handoffs (id TEXT PRIMARY KEY, ticket_hash TEXT, user_id TEXT, used_at INTEGER, expires_at INTEGER, created_at INTEGER)").run();

  await db.prepare("INSERT INTO users (id, username, email, display_name, role, email_verified_at) VALUES ('eff112-a', 'a', 'A@Example.com', 'A', 'student', NULL), ('eff112-b', 'b', 'b@example.com', 'B', 'student', 42)").run();
  await db.prepare("INSERT INTO auth_identities (provider, provider_subject, user_id) VALUES ('google', 'sub-a', 'eff112-a')").run();
  await db.prepare("INSERT INTO oauth_states (state, nonce, return_to, invite_id, expires_at, created_at) VALUES ('state-live', 'n1', '/login', 'inv-1', ?, 1), ('state-old', 'n2', '/login', NULL, ?, 1)").bind(NOW + 60_000, NOW - 1).run();
  await db.prepare("INSERT INTO auth_handoffs (id, ticket_hash, user_id, used_at, expires_at, created_at) VALUES ('h1', 'hash-live', 'eff112-a', NULL, ?, 1), ('h2', 'hash-spent', 'eff112-a', 5, ?, 1), ('h3', 'hash-orphan', 'eff112-gone', NULL, ?, 1)").bind(NOW + 60_000, NOW + 60_000, NOW + 60_000).run();
});

describe("google account-exists fold", () => {
  it("a linked identity answers true in one statement", async () => {
    seen.length = 0;
    expect(await googleAccountExists(countingDb, { sub: "sub-a", email: "nobody@example.com" })).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it("an email-only account answers true in one statement (was two)", async () => {
    seen.length = 0;
    expect(await googleAccountExists(countingDb, { sub: "sub-new", email: "a@example.com" })).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it("a stranger answers false in one statement (was two)", async () => {
    seen.length = 0;
    expect(await googleAccountExists(countingDb, { sub: "sub-new", email: "new@example.com" })).toBe(false);
    expect(seen).toHaveLength(1);
  });
});

describe("oauth state spend fold", () => {
  it("spends and answers with the row in one statement (was two)", async () => {
    seen.length = 0;
    const row = await spendOauthState(countingDb, "state-live", NOW);
    expect(row).toMatchObject({ state: "state-live", nonce: "n1", return_to: "/login", invite_id: "inv-1" });
    expect(seen).toHaveLength(1);
    // Spent: a replayed callback gets nothing.
    expect(await spendOauthState(countingDb, "state-live", NOW)).toBeNull();
  });

  it("an expired state answers null and stays for the cron prune", async () => {
    seen.length = 0;
    expect(await spendOauthState(countingDb, "state-old", NOW)).toBeNull();
    expect(seen).toHaveLength(1);
    const left = await (env.DB as any).prepare("SELECT state FROM oauth_states WHERE state = 'state-old'").first();
    expect(left?.state).toBe("state-old");
  });
});

describe("handoff user fold", () => {
  it("ticket and user ride one statement (was two)", async () => {
    seen.length = 0;
    const found = await readHandoffUser(countingDb, "hash-live", NOW);
    expect(found?.handoffId).toBe("h1");
    expect(found?.user).toMatchObject({ id: "eff112-a", username: "a" });
    expect(seen).toHaveLength(1);
  });

  it("spent, orphaned and unknown tickets all answer null in one statement", async () => {
    for (const hash of ["hash-spent", "hash-orphan", "hash-none"]) {
      seen.length = 0;
      expect(await readHandoffUser(countingDb, hash, NOW)).toBeNull();
      expect(seen).toHaveLength(1);
    }
  });
});

describe("email-verified stamp fold", () => {
  it("stamps and answers with the fresh row in one statement (was two)", async () => {
    const db = env.DB as any;
    const user = await db.prepare("SELECT * FROM users WHERE id = 'eff112-a'").first();
    seen.length = 0;
    const fresh = await markEmailVerified(countingDb, user, NOW);
    expect(fresh.email_verified_at).toBe(NOW);
    expect(seen).toHaveLength(1);
  });

  it("an earlier stamp is kept, still one statement", async () => {
    const db = env.DB as any;
    const user = await db.prepare("SELECT * FROM users WHERE id = 'eff112-b'").first();
    seen.length = 0;
    const fresh = await markEmailVerified(countingDb, user, NOW);
    expect(fresh.email_verified_at).toBe(42);
    expect(seen).toHaveLength(1);
  });
});
