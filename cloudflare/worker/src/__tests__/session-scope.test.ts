/**
 * The batch a session stands in.
 *
 * This is the piece the client-routing work rests on: a request's scope has to
 * come from somewhere the client cannot get wrong, and for anyone signed in that
 * somewhere is the session row. These tests run against the real baseline
 * migration, because half the rule is a database trigger — a stub would prove
 * only that the stub agrees with itself.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { applyBaselineSchema } from "./helpers/schema";
import { resolveSessionCohort, SessionScopeRefused } from "../session-scope";

const db = () => testEnv.DB as unknown as D1Database;
const at = 1_000;

// One database per file (the pool's rule), so the schema is applied once and
// each test seeds its own rows under its own ids.
beforeAll(async () => {
  await applyBaselineSchema(db());
});

async function user(id: string) {
  await db()
    .prepare("INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, ?, 'h', 's', ?, ?)")
    .bind(id, id, id, at, at)
    .run();
}

async function member(userId: string, cohortId: string, opts: { primary?: boolean; joined?: number } = {}) {
  await db()
    .prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, joined_at) VALUES (?, ?, 'student', ?, ?)")
    .bind(userId, cohortId, opts.primary ? 1 : 0, opts.joined ?? at)
    .run();
}

async function batch(id: string) {
  await db()
    .prepare("INSERT INTO cohorts (id, label, kind, created_at, updated_at) VALUES (?, ?, 'batch', ?, ?)")
    .bind(id, id, at, at)
    .run();
}

async function globalGrant(userId: string) {
  await db()
    .prepare("INSERT INTO staff_grants (user_id, cohort_id, role, granted_at) VALUES (?, NULL, 'instance_admin', ?)")
    .bind(userId, at)
    .run();
}

describe("resolveSessionCohort", () => {
  it("gives a student their batch, with no flags set anywhere", async () => {
    await batch("b-one");
    await user("u-one");
    await member("u-one", "b-one");
    expect(await resolveSessionCohort(db(), "u-one")).toEqual({ cohortId: "b-one", why: "membership" });
  });

  it("follows the live membership after a move, not the closed one", async () => {
    await batch("b-from");
    await batch("b-to");
    await user("u-moved");
    await member("u-moved", "b-from", { primary: true, joined: at });
    // A move: the old row is closed, the new one is live. One live membership.
    await db().prepare("UPDATE user_cohorts SET left_at = ? WHERE user_id = 'u-moved'").bind(at + 500).run();
    await member("u-moved", "b-to", { joined: at + 500 });
    expect(await resolveSessionCohort(db(), "u-moved")).toEqual({ cohortId: "b-to", why: "membership" });
  });

  it("several live memberships land at home: the primary wins", async () => {
    await batch("b-two1");
    await batch("b-two2");
    await user("u-two");
    await member("u-two", "b-two2", { joined: at });
    await member("u-two", "b-two1", { primary: true, joined: at + 10 });
    expect(await resolveSessionCohort(db(), "u-two")).toEqual({ cohortId: "b-two1", why: "membership" });
    // But there is still exactly one primary — the schema holds that half.
    await expect(
      db().prepare("UPDATE user_cohorts SET is_primary = 1 WHERE user_id = 'u-two' AND cohort_id = 'b-two2'").run(),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("lets an instance admin with no batch sign in, with no batch", async () => {
    await user("admin-global");
    await globalGrant("admin-global");
    expect(await resolveSessionCohort(db(), "admin-global")).toEqual({ cohortId: null, why: "global" });
  });

  it("refuses a user with no batch and no global grant", async () => {
    await user("nobody");
    expect(await resolveSessionCohort(db(), "nobody")).toEqual({ cohortId: null, why: "none" });
  });

  it("does not count a revoked global grant", async () => {
    await user("admin-revoked");
    await db()
      .prepare("INSERT INTO staff_grants (user_id, cohort_id, role, granted_at, revoked_at) VALUES (?, NULL, 'instance_admin', ?, ?)")
      .bind("admin-revoked", at, at + 1)
      .run();
    expect(await resolveSessionCohort(db(), "admin-revoked")).toEqual({ cohortId: null, why: "none" });
  });
});

describe("the schema holds the same rule", () => {
  const insertSession = (id: string, userId: string, cohortId: string | null) =>
    db()
      .prepare("INSERT INTO sessions (id, user_id, active_cohort_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, userId, cohortId, `hash-${id}`, at + 1_000, at)
      .run();

  it("accepts a session in a batch the user belongs to", async () => {
    await batch("b-ok");
    await user("u-ok");
    await member("u-ok", "b-ok");
    await expect(insertSession("s1", "u-ok", "b-ok")).resolves.toBeTruthy();
  });

  it("refuses a session in a batch the user does not belong to", async () => {
    await batch("b-own");
    await batch("b-other");
    await user("u-foreign");
    await member("u-foreign", "b-own");
    await expect(insertSession("s2", "u-foreign", "b-other")).rejects.toThrow(/not a live membership/);
  });

  it("refuses a session with no batch for someone who is not instance-wide", async () => {
    await batch("b-null");
    await user("u-null");
    await member("u-null", "b-null");
    await expect(insertSession("s3", "u-null", null)).rejects.toThrow(/needs a global grant/);
  });

  it("accepts a session with no batch for a global admin", async () => {
    await user("admin-session");
    await globalGrant("admin-session");
    await expect(insertSession("s4", "admin-session", null)).resolves.toBeTruthy();
  });

  it("refuses to move a session into a batch its user has left", async () => {
    await batch("b-left1");
    await batch("b-left2");
    await user("u-left");
    await member("u-left", "b-left1");
    // A move out of b-left1: the old row is closed, the new one is live, so a
    // session can stand in b-left2 and be asked to go back to a batch the user
    // has left.
    await db().prepare("UPDATE user_cohorts SET left_at = ? WHERE user_id = 'u-left' AND cohort_id = 'b-left1'").bind(at + 1).run();
    await member("u-left", "b-left2", { joined: at + 1 });
    await insertSession("s5", "u-left", "b-left2");
    await expect(db().prepare("UPDATE sessions SET active_cohort_id = 'b-left1' WHERE id = 's5'").run()).rejects.toThrow(/not a live membership/);
  });
});

describe("the refusal a login gets", () => {
  it("is a typed refusal, not a 500", () => {
    const refused = new SessionScopeRefused();
    expect(refused.code).toBe("no_membership");
    expect(refused.message).toMatch(/batch/);
  });
});
