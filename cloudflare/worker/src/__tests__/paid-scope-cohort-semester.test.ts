/**
 * Paid grants belong to the cohort/semester they were sold for.
 *
 * A pack id is only unique inside a cohort: batch 61's `qbank/cardio`
 * and a group cohort's `qbank/cardio` are different content under one
 * id. Grants used to be instance-wide and verdicts were judged against
 * the reader's ACTIVE cohort / HOME semester, so a purchase in one
 * batch opened the same pack id in another, the primary batch's cohort
 * grant leaked into a group, and the group's own grant was refused to
 * a member deep-linking in while active elsewhere. These tests pin the
 * resolved-scope verdict and the scoped-grant resolution (migration
 * 0060), plus the small surfaces that carried the same leak: edit
 * events, choice-stats keys, and the exam cohort gate.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  grantEntitlement,
  parseBillingSettings,
  parseGrant,
  readEntitlementsForUser,
  resolveAccess,
} from "../entitlements";
import { blockedPacksFor, packAccessFor, type ContentReader } from "../pack-access";
import { listContentEditEvents, recordContentEditEvent } from "../content-edit-events";
import { scopedStatsUid } from "../question-stats-write";
import { hasExamCohortAccess } from "../exams";

const NOW = 1_790_000_000_000;
const BILLING = parseBillingSettings({
  plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD", packIds: ["qbank/cardio"] }],
  paidPacks: ["qbank/cardio"],
});

// The 0060 shape: scope columns + the scope-aware live unique index.
beforeEach(async () => {
  await env.DB.prepare("DROP TABLE IF EXISTS entitlements").run();
  await env.DB.prepare(
    `CREATE TABLE entitlements (
      id TEXT PRIMARY KEY,
      subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'cohort')),
      subject_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('plan', 'pack')),
      item_key TEXT NOT NULL,
      cohort_id TEXT,
      semester_id TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      note TEXT,
      granted_by TEXT,
      granted_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      revoked_by TEXT)`,
  ).run();
  await env.DB.prepare(
    "CREATE UNIQUE INDEX entitlements_live_unique ON entitlements(subject_type, subject_id, kind, item_key, COALESCE(cohort_id, ''), COALESCE(semester_id, '')) WHERE revoked_at IS NULL",
  ).run();
});

let seq = 0;
async function grant(input: Record<string, unknown>) {
  const parsed = parseGrant(input, BILLING, NOW);
  if (!parsed.ok) throw new Error(parsed.error);
  seq += 1;
  return grantEntitlement(env.DB, parsed.value, { id: `g${seq}`, actorId: "admin1", nowMs: NOW });
}

const reader: ContentReader = { kind: "student", userId: "u1", role: "student", cohort: "61", semester: "61-s9" };
const PATH = "qbank/cardio/questions.json";

describe("scoped grants resolve only in their scope", () => {
  it("a pack bought for batch 61 does not open the same pack id in a group cohort", async () => {
    await grant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: "qbank/cardio", cohortId: "61" });
    const home = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope: { cohortId: "61", semesterId: "61-s9" } });
    expect(home.allowed).toBe(true);
    const group = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope: { cohortId: "mrcp", semesterId: null } });
    expect(group.allowed).toBe(false);
    expect(group.code).toBe("pack_requires_purchase");
    const blocked = await blockedPacksFor({ db: env.DB, reader, billing: BILLING, scope: { cohortId: "mrcp", semesterId: null } });
    expect(blocked.has("qbank/cardio")).toBe(true);
  });

  it("a semester-scoped grant opens only in that semester, not batch-wide", async () => {
    await grant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: "qbank/cardio", cohortId: "61", semesterId: "61-s10" });
    const s10 = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope: { cohortId: "61", semesterId: "61-s10" } });
    expect(s10.allowed).toBe(true);
    const s9 = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope: { cohortId: "61", semesterId: "61-s9" } });
    expect(s9.allowed).toBe(false);
    const batchWide = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope: { cohortId: "61", semesterId: null } });
    expect(batchWide.allowed).toBe(false);
  });

  it("a legacy unscoped grant still opens everywhere", async () => {
    await grant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: "qbank/cardio" });
    for (const scope of [{ cohortId: "61", semesterId: "61-s9" }, { cohortId: "mrcp", semesterId: null }]) {
      const verdict = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope });
      expect(verdict.allowed).toBe(true);
    }
  });

  it("the same pack sold for two batches is two live purchases", async () => {
    await grant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: "qbank/cardio", cohortId: "61" });
    await grant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: "qbank/cardio", cohortId: "mrcp" });
    const rows = await env.DB.prepare("SELECT cohort_id FROM entitlements WHERE revoked_at IS NULL ORDER BY cohort_id").all<{ cohort_id: string }>();
    expect((rows.results ?? []).map((r) => r.cohort_id)).toEqual(["61", "mrcp"]);
  });

  it("a cohort grant opens in its cohort, not the reader's home batch", async () => {
    await grant({ subjectType: "cohort", subjectId: "mrcp", kind: "pack", packId: "qbank/cardio" });
    // Reader is active in 61 (home) but resolved into the group.
    const group = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope: { cohortId: "mrcp", semesterId: null } });
    expect(group.allowed).toBe(true);
    const home = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope: { cohortId: "61", semesterId: "61-s9" } });
    expect(home.allowed).toBe(false);
  });

  it("a cohort grant narrowed to a semester opens only there", async () => {
    await grant({ subjectType: "cohort", subjectId: "61", kind: "pack", packId: "qbank/cardio", semesterId: "61-s10" });
    const s10 = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope: { cohortId: "61", semesterId: "61-s10" } });
    expect(s10.allowed).toBe(true);
    const s9 = await packAccessFor({ db: env.DB, reader, contentPath: PATH, billing: BILLING, scope: { cohortId: "61", semesterId: "61-s9" } });
    expect(s9.allowed).toBe(false);
  });

  it("a scoped plan grant carries its bundled packs and perks only in scope", async () => {
    await grant({ subjectType: "user", subjectId: "u1", kind: "plan", planId: "pro", cohortId: "mrcp" });
    const inGroup = resolveAccess(await readEntitlementsForUser(env.DB, "u1", "mrcp", null), BILLING, NOW);
    expect(inGroup.plan?.id).toBe("pro");
    expect(inGroup.packs.has("qbank/cardio")).toBe(true);
    const atHome = resolveAccess(await readEntitlementsForUser(env.DB, "u1", "61", "61-s9"), BILLING, NOW);
    expect(atHome.plan).toBeNull();
    expect(atHome.packs.size).toBe(0);
  });

  it("parseGrant refuses a malformed scope and a cohort subject scoped elsewhere", () => {
    expect(parseGrant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: "qbank/cardio", cohortId: "../61" }, BILLING, NOW).ok).toBe(false);
    expect(parseGrant({ subjectType: "cohort", subjectId: "61", kind: "pack", packId: "qbank/cardio", cohortId: "mrcp" }, BILLING, NOW).ok).toBe(false);
    expect(parseGrant({ subjectType: "user", subjectId: "u1", kind: "pack", packId: "qbank/cardio", semesterId: "61 s10" }, BILLING, NOW).ok).toBe(false);
  });
});

describe("the small surfaces that carried the same leak", () => {
  it("edit events: a semester publish is invisible to the batch's other semesters", async () => {
    await env.DB.prepare("DROP TABLE IF EXISTS content_edit_events").run();
    await env.DB.prepare(
      `CREATE TABLE content_edit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, pack_uid TEXT NOT NULL, pack_title TEXT NOT NULL,
        category TEXT NOT NULL, content_version TEXT NOT NULL, changes_json TEXT NOT NULL,
        changed_total INTEGER NOT NULL, created_at INTEGER NOT NULL, cohort_id TEXT, semester_id TEXT)`,
    ).run();
    const base = { DB: env.DB, COHORT: "61" } as any;
    await recordContentEditEvent({ ...base, SEMESTER: "61-s10" }, {
      packUid: "uid-s10", packTitle: "S10 pack", category: "qbank", contentVersion: "1", edits: [], changedTotal: 1,
    });
    await recordContentEditEvent({ ...base, SEMESTER: null }, {
      packUid: "uid-batch", packTitle: "Batch pack", category: "qbank", contentVersion: "2", edits: [], changedTotal: 1,
    });
    const s9 = await listContentEditEvents({ ...base, SEMESTER: "61-s9" }, 0);
    expect((s9?.events ?? []).map((e) => e.pack_uid)).toEqual(["uid-batch"]);
    const s10 = await listContentEditEvents({ ...base, SEMESTER: "61-s10" }, 0);
    expect((s10?.events ?? []).map((e) => e.pack_uid).sort()).toEqual(["uid-batch", "uid-s10"]);
    const batchWide = await listContentEditEvents({ ...base, SEMESTER: null }, 0);
    expect((batchWide?.events ?? []).map((e) => e.pack_uid)).toEqual(["uid-batch"]);
  });

  it("choice stats keys are scope-prefixed", () => {
    expect(scopedStatsUid("61", "61-s10", "uid1")).toBe("61/61-s10/uid1");
    expect(scopedStatsUid("mrcp", null, "uid1")).toBe("mrcp//uid1");
    expect(scopedStatsUid("61", "61-s10", "uid1")).not.toBe(scopedStatsUid("61", "61-s9", "uid1"));
  });

  it("the exam gate follows the resolved cohort, not the home batch", () => {
    const user = { cohort_id: "61" };
    expect(hasExamCohortAccess({ cohort_id: "mrcp" }, user, "mrcp")).toBe(true);
    expect(hasExamCohortAccess({ cohort_id: "61" }, user, "mrcp")).toBe(false);
    expect(hasExamCohortAccess({ cohort_id: "61" }, user)).toBe(true);
  });
});
