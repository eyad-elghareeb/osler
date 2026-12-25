/**
 * The legacy mirrors and the scope rows, kept in step.
 *
 * Registration and the admin panels still write `users.cohort_id` /
 * `users.role` / `user_scopes`; the seam resolves from `user_cohorts` +
 * `staff_grants`. These tests pin the sync that stops a newly created
 * account from being refused at its first login, a moved student from
 * keeping their old batch through a live session, and a demoted admin
 * from keeping a grant the panel says is gone.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { applyBaselineSchema } from "./helpers/schema";
import { setMemberships, syncMembership, syncStaffGrant, membershipCohort } from "../scope-sync";
import { resolveSessionCohort } from "../session-scope";

const db = () => testEnv.DB as unknown as D1Database;
const at = 2_000;

beforeAll(async () => {
  await applyBaselineSchema(db());
});

async function user(id: string) {
  await db()
    .prepare("INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, ?, 'h', 's', ?, ?)")
    .bind(id, id, id, at, at)
    .run();
}

const liveMembership = (id: string) =>
  db().prepare("SELECT cohort_id FROM user_cohorts WHERE user_id = ? AND left_at IS NULL").bind(id).first<{ cohort_id: string }>();
const liveGrants = async (id: string) =>
  ((await db().prepare("SELECT cohort_id, role FROM staff_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY role").bind(id).all()).results ?? [])
    .map((r: Record<string, unknown>) => [r.cohort_id, r.role]);

describe("syncMembership", () => {
  it("a signup in a named batch can sign in standing in it", async () => {
    await user("sync-new");
    await syncMembership(db(), { userId: "sync-new", cohortId: "batch-2027", source: "invite", nowMs: at });
    expect((await liveMembership("sync-new"))?.cohort_id).toBe("batch-2027");
    expect(await resolveSessionCohort(db(), "sync-new")).toEqual({ cohortId: "batch-2027", why: "membership" });
  });

  it("an invalid or reserved legacy value lands in default", async () => {
    expect(membershipCohort("Batch 2027!")).toBe("default");
    expect(membershipCohort("shared")).toBe("default");
    expect(membershipCohort(null)).toBe("default");
    await user("sync-legacy");
    await syncMembership(db(), { userId: "sync-legacy", cohortId: "Batch 2027!", source: "self", nowMs: at });
    expect((await liveMembership("sync-legacy"))?.cohort_id).toBe("default");
  });

  it("moving the primary keeps other memberships and follows home sessions", async () => {
    await user("sync-move");
    await syncMembership(db(), { userId: "sync-move", cohortId: "batch-a", source: "manual", nowMs: at });
    // A second, group membership an admin checked (the MRCP shape).
    await db()
      .prepare("INSERT INTO cohorts (id, label, kind, created_at, updated_at) VALUES ('mrcp-move', 'MRCP', 'group', ?, ?)")
      .bind(at, at).run();
    await db()
      .prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at) VALUES ('sync-move', 'mrcp-move', 'student', 0, 'manual', ?)")
      .bind(at).run();
    await db()
      .prepare("INSERT INTO sessions (id, user_id, active_cohort_id, token_hash, expires_at, created_at) VALUES ('sess-move', 'sync-move', 'batch-a', 'h-move', ?, ?)")
      .bind(at + 86_400_000, at)
      .run();
    await db()
      .prepare("INSERT INTO sessions (id, user_id, active_cohort_id, token_hash, expires_at, created_at) VALUES ('sess-group', 'sync-move', 'mrcp-move', 'h2', ?, ?)")
      .bind(at + 86_400_000, at)
      .run();
    await syncMembership(db(), { userId: "sync-move", cohortId: "batch-b", source: "manual", nowMs: at + 10 });
    // Primary moved; batch-a and MRCP memberships both survive — only the
    // checklist removes a membership.
    const live = ((await db()
      .prepare("SELECT cohort_id, is_primary FROM user_cohorts WHERE user_id = 'sync-move' AND left_at IS NULL ORDER BY cohort_id")
      .all()).results ?? []).map((r: Record<string, unknown>) => [r.cohort_id, r.is_primary]);
    expect(live).toEqual([["batch-a", 0], ["batch-b", 1], ["mrcp-move", 0]]);
    const home = await db().prepare("SELECT active_cohort_id FROM sessions WHERE id = 'sess-move'").first<{ active_cohort_id: string }>();
    expect(home?.active_cohort_id).toBe("batch-b");
    const group = await db().prepare("SELECT active_cohort_id FROM sessions WHERE id = 'sess-group'").first<{ active_cohort_id: string }>();
    expect(group?.active_cohort_id).toBe("mrcp-move");
    expect(await resolveSessionCohort(db(), "sync-move")).toEqual({ cohortId: "batch-b", why: "membership" });
  });

  it("the checklist sets exactly the checked cohorts, primary and mirror included", async () => {
    await user("sync-checklist");
    await syncMembership(db(), { userId: "sync-checklist", cohortId: "batch-61", source: "invite", nowMs: at });
    for (const [id, kind] of [["batch-62", "batch"], ["mrcp-check", "group"]] as const) {
      await db()
        .prepare("INSERT OR IGNORE INTO cohorts (id, label, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
        .bind(id, id, kind, at, at).run();
    }
    await db()
      .prepare("INSERT INTO sessions (id, user_id, active_cohort_id, token_hash, expires_at, created_at) VALUES ('sess-check', 'sync-checklist', 'batch-61', 'h-check', ?, ?)")
      .bind(at + 86_400_000, at).run();
    // Check 61 + MRCP: both live, 61 primary, session untouched.
    await setMemberships(db(), {
      userId: "sync-checklist", cohortIds: ["batch-61", "mrcp-check"], primaryId: "batch-61", nowMs: at + 10,
    });
    let live = ((await db()
      .prepare("SELECT cohort_id, is_primary FROM user_cohorts WHERE user_id = 'sync-checklist' AND left_at IS NULL ORDER BY cohort_id")
      .all()).results ?? []).map((r: Record<string, unknown>) => [r.cohort_id, r.is_primary]);
    expect(live).toEqual([["batch-61", 1], ["mrcp-check", 0]]);
    // Uncheck 61, primary becomes MRCP: 61 closes (history kept), the
    // session standing in 61 lands on the new primary, mirror follows.
    await setMemberships(db(), {
      userId: "sync-checklist", cohortIds: ["mrcp-check"], primaryId: "mrcp-check", nowMs: at + 20,
    });
    live = ((await db()
      .prepare("SELECT cohort_id, is_primary FROM user_cohorts WHERE user_id = 'sync-checklist' AND left_at IS NULL ORDER BY cohort_id")
      .all()).results ?? []).map((r: Record<string, unknown>) => [r.cohort_id, r.is_primary]);
    expect(live).toEqual([["mrcp-check", 1]]);
    const closed = await db()
      .prepare("SELECT left_at FROM user_cohorts WHERE user_id = 'sync-checklist' AND cohort_id = 'batch-61'")
      .first<{ left_at: number }>();
    expect(closed?.left_at).toBe(at + 20);
    const session = await db().prepare("SELECT active_cohort_id FROM sessions WHERE id = 'sess-check'").first<{ active_cohort_id: string }>();
    expect(session?.active_cohort_id).toBe("mrcp-check");
    // The fresh chain has no users.cohort_id mirror; the primary flag is
    // the record, and a fresh session lands there.
    expect(await resolveSessionCohort(db(), "sync-checklist")).toEqual({ cohortId: "mrcp-check", why: "membership" });
  });
});

describe("syncStaffGrant", () => {
  it("admin and content_admin become global grants; student revokes them", async () => {
    await user("sync-admin");
    await syncStaffGrant(db(), { userId: "sync-admin", role: "admin", nowMs: at });
    expect(await liveGrants("sync-admin")).toEqual([[null, "instance_admin"]]);
    await syncStaffGrant(db(), { userId: "sync-admin", role: "content_admin", nowMs: at + 10 });
    expect(await liveGrants("sync-admin")).toEqual([[null, "content_admin"]]);
    await syncStaffGrant(db(), { userId: "sync-admin", role: "student", nowMs: at + 20 });
    expect(await liveGrants("sync-admin")).toEqual([]);
  });

  it("re-syncing the same tier does not stack grants", async () => {
    await user("sync-twice");
    await syncStaffGrant(db(), { userId: "sync-twice", role: "admin", nowMs: at });
    await syncStaffGrant(db(), { userId: "sync-twice", role: "admin", nowMs: at + 10 });
    expect(await liveGrants("sync-twice")).toEqual([[null, "instance_admin"]]);
  });

  it("a batch-scoped grant survives a legacy role edit", async () => {
    await user("sync-scoped");
    await db()
      .prepare("INSERT INTO cohorts (id, label, kind, created_at, updated_at) VALUES ('batch-scoped', 'batch-scoped', 'batch', ?, ?)")
      .bind(at, at)
      .run();
    await db()
      .prepare("INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_at) VALUES ('g-scoped', 'sync-scoped', 'batch-scoped', 'batch_admin', ?)")
      .bind(at)
      .run();
    await syncStaffGrant(db(), { userId: "sync-scoped", role: "student", nowMs: at + 10 });
    expect(await liveGrants("sync-scoped")).toEqual([["batch-scoped", "batch_admin"]]);
  });
});
