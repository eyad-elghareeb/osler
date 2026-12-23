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
import { syncMembership, syncStaffGrant, membershipCohort } from "../scope-sync";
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

  it("a move closes the old row, follows live sessions, and can move back", async () => {
    await user("sync-move");
    await syncMembership(db(), { userId: "sync-move", cohortId: "batch-a", source: "manual", nowMs: at });
    await db()
      .prepare("INSERT INTO sessions (id, user_id, active_cohort_id, token_hash, expires_at, created_at) VALUES ('sess-move', 'sync-move', 'batch-a', 'h', ?, ?)")
      .bind(at + 86_400_000, at)
      .run();
    await syncMembership(db(), { userId: "sync-move", cohortId: "batch-b", source: "manual", nowMs: at + 10 });
    expect((await liveMembership("sync-move"))?.cohort_id).toBe("batch-b");
    const session = await db().prepare("SELECT active_cohort_id FROM sessions WHERE id = 'sess-move'").first<{ active_cohort_id: string }>();
    expect(session?.active_cohort_id).toBe("batch-b");
    const closed = await db()
      .prepare("SELECT left_at FROM user_cohorts WHERE user_id = 'sync-move' AND cohort_id = 'batch-a'")
      .first<{ left_at: number }>();
    expect(closed?.left_at).toBe(at + 10);
    await syncMembership(db(), { userId: "sync-move", cohortId: "batch-a", source: "manual", nowMs: at + 20 });
    expect((await liveMembership("sync-move"))?.cohort_id).toBe("batch-a");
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
