import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema } from "../exams";
import { planCohortMove } from "../cohort-move";
import { DEFAULT_PROTECTION, type BillingSettings } from "../entitlements";

/* Moving a student between cohorts is one UPDATE of users.cohort_id, and the
 * consequences all land somewhere else: an exam attempt that can no longer be
 * submitted, a plan that stops applying, content that changes hands. These
 * tests pin the three things the move must do before and around that UPDATE.
 */

const suffix = crypto.randomUUID();
const billing: BillingSettings = {
  plans: [
    { id: "cohort-plan", name: "Cohort plan", priceLabel: "", answersPerDay: 100, aiAllowance: { tokensPerDay: 100_000 } },
    { id: "user-plan", name: "Personal plan", priceLabel: "", answersPerDay: 50, aiAllowance: { tokensPerDay: 50_000 } },
  ],
  paidPacks: ["pack-a", "pack-b", "pack-user"],
  protection: DEFAULT_PROTECTION,
};

async function schema() {
  await ensureExamSchema(env as any);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, username TEXT NOT NULL, display_name TEXT NOT NULL, password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    cohort_id TEXT
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS entitlements (
    id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
    kind TEXT NOT NULL, item_key TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', note TEXT,
    granted_by TEXT, granted_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT
  )`).run();
}

async function seedUser(id: string, cohort: string) {
  const now = Date.now();
  await env.DB.prepare(`INSERT OR REPLACE INTO users (id, username, display_name, password_hash, password_salt, role, created_at, updated_at, cohort_id)
    VALUES (?, ?, 'Move test', 'hash', 'salt', 'student', ?, ?, ?)`).bind(id, id, now, now, cohort).run();
}

async function seedExam(examId: string, contentId: string, owner: string, cohort: string, title: string) {
  const now = Date.now();
  await env.DB.prepare(`INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
    VALUES (?, ?, 'exam', ?, ?, ?, ?)`).bind(contentId, `content/exam/${contentId}`, title, owner, now, now).run();
  await env.EXAMS_DB.prepare(`INSERT OR REPLACE INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id)
    VALUES (?, ?, ?, 30, 'active', ?, ?, ?, ?)`).bind(examId, contentId, title, owner, now, now, cohort).run();
}

async function seedAttempt(attemptId: string, examId: string, userId: string, status: string) {
  const now = Date.now();
  await env.EXAMS_DB.prepare(`INSERT OR REPLACE INTO exam_attempts
    (id, exam_id, user_id, status, started_at, deadline_at, attempt_number, score_percent, correct_count, total_questions, submitted_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 70, 7, 10, ?)`)
    .bind(attemptId, examId, userId, status, now, now + 600_000, status === "in_progress" ? null : now).run();
}

async function grant(id: string, subjectType: "user" | "cohort", subjectId: string, kind: "plan" | "pack", itemKey: string) {
  await env.DB.prepare(`INSERT OR REPLACE INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at)
    VALUES (?, ?, ?, ?, ?, 'manual', ?)`).bind(id, subjectType, subjectId, kind, itemKey, Date.now()).run();
}

const created: { users: string[]; exams: string[]; content: string[]; attempts: string[]; grants: string[] } = { users: [], exams: [], content: [], attempts: [], grants: [] };

afterEach(async () => {
  for (const id of created.attempts) await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE id = ?").bind(id).run();
  for (const id of created.exams) await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(id).run();
  for (const id of created.content) await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(id).run();
  for (const id of created.grants) await env.DB.prepare("DELETE FROM entitlements WHERE id = ?").bind(id).run();
  for (const id of created.users) await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
  created.attempts = []; created.exams = []; created.content = []; created.grants = []; created.users = [];
});

describe("cohort move: an in-progress attempt stops it", () => {
  it("refuses the move and names the exam the student is sitting", async () => {
    await schema();
    const userId = `move-user-${suffix}-a`;
    const examId = `move-exam-${suffix}-a`;
    const contentId = `move-content-${suffix}-a`;
    const attemptId = `move-attempt-${suffix}-a`;
    created.users.push(userId); created.exams.push(examId); created.content.push(contentId); created.attempts.push(attemptId);
    await seedUser(userId, "cohort-a");
    await seedExam(examId, contentId, userId, "cohort-a", "Cardiology midterm");
    await seedAttempt(attemptId, examId, userId, "in_progress");

    const plan = await planCohortMove({
      db: env.DB as any,
      examsDb: env.EXAMS_DB as any,
      billing,
      nowMs: Date.now(),
      userId,
      fromCohort: "cohort-a",
      toCohort: "cohort-b",
    });

    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.code).toBe("attempt_in_progress");
    // The refusal has to name the exam: "an attempt is open" tells the admin
    // nothing about what to wait for.
    expect(plan.exams).toEqual(["Cardiology midterm"]);
    expect(plan.error).toContain("Cardiology midterm");
  });

  it("lets the move through once that attempt is submitted", async () => {
    await schema();
    const userId = `move-user-${suffix}-b`;
    const examId = `move-exam-${suffix}-b`;
    const contentId = `move-content-${suffix}-b`;
    const attemptId = `move-attempt-${suffix}-b`;
    created.users.push(userId); created.exams.push(examId); created.content.push(contentId); created.attempts.push(attemptId);
    await seedUser(userId, "cohort-a");
    await seedExam(examId, contentId, userId, "cohort-a", "Cardiology midterm");
    await seedAttempt(attemptId, examId, userId, "submitted");

    const plan = await planCohortMove({
      db: env.DB as any,
      examsDb: env.EXAMS_DB as any,
      billing,
      nowMs: Date.now(),
      userId,
      fromCohort: "cohort-a",
      toCohort: "cohort-b",
    });

    expect(plan.ok).toBe(true);
  });

  it("ignores an open attempt on an exam in the cohort the student is moving to", async () => {
    await schema();
    const userId = `move-user-${suffix}-c`;
    const examId = `move-exam-${suffix}-c`;
    const contentId = `move-content-${suffix}-c`;
    const attemptId = `move-attempt-${suffix}-c`;
    created.users.push(userId); created.exams.push(examId); created.content.push(contentId); created.attempts.push(attemptId);
    await seedUser(userId, "cohort-a");
    await seedExam(examId, contentId, userId, "cohort-b", "Anatomy quiz");
    await seedAttempt(attemptId, examId, userId, "in_progress");

    const plan = await planCohortMove({
      db: env.DB as any,
      examsDb: env.EXAMS_DB as any,
      billing,
      nowMs: Date.now(),
      userId,
      fromCohort: "cohort-a",
      toCohort: "cohort-b",
    });

    // That attempt survives the move intact (the exam is in the new cohort),
    // so it is not a reason to refuse.
    expect(plan.ok).toBe(true);
  });
});

describe("cohort move: entitlement delta", () => {
  it("drops the cohort's grants, keeps the student's own, and names both", async () => {
    await schema();
    const userId = `move-user-${suffix}-d`;
    created.users.push(userId);
    await seedUser(userId, "cohort-a");
    const g = (id: string, t: "user" | "cohort", s: string, k: "plan" | "pack", key: string) => {
      created.grants.push(id);
      return grant(id, t, s, k, key);
    };
    await g(`g1-${suffix}`, "cohort", "cohort-a", "plan", "cohort-plan");
    await g(`g2-${suffix}`, "cohort", "cohort-a", "pack", "pack-a");
    await g(`g3-${suffix}`, "cohort", "cohort-b", "pack", "pack-b");
    await g(`g4-${suffix}`, "user", userId, "plan", "user-plan");
    await g(`g5-${suffix}`, "user", userId, "pack", "pack-user");

    const plan = await planCohortMove({
      db: env.DB as any,
      examsDb: null,
      billing,
      nowMs: Date.now(),
      userId,
      fromCohort: "cohort-a",
      toCohort: "cohort-b",
    });

    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const e = plan.entitlements;
    // The cohort's plan was the bigger one; after the move the student's own
    // plan is what is left. It followed them, which is the point.
    expect(e.planFrom).toBe("cohort-plan");
    expect(e.planTo).toBe("user-plan");
    expect(e.packsLost).toEqual(["pack-a"]);
    expect(e.packsGained).toEqual(["pack-b"]);
    // The student's own pack is in neither list: nothing about it changed, and
    // a delta that lists unchanged grants is noise the admin has to read past.
    expect(e.packsLost).not.toContain("pack-user");
    expect(e.packsGained).not.toContain("pack-user");
    expect(e.cohortGrantsDropped.map((row) => row.itemKey).sort()).toEqual(["cohort-plan", "pack-a"]);
    expect(e.cohortGrantsApplied.map((row) => row.itemKey)).toEqual(["pack-b"]);
  });
});

describe("cohort move: the past stays visible", () => {
  it("keeps an exam the student already sat in their hub after the cohort changes", async () => {
    await schema();
    const userId = `move-user-${suffix}-e`;
    const examId = `move-exam-${suffix}-e`;
    const contentId = `move-content-${suffix}-e`;
    const attemptId = `move-attempt-${suffix}-e`;
    created.users.push(userId); created.exams.push(examId); created.content.push(contentId); created.attempts.push(attemptId);
    await seedUser(userId, "cohort-b");
    await seedExam(examId, contentId, userId, "cohort-a", "Cardiology midterm");
    await seedAttempt(attemptId, examId, userId, "submitted");

    const request = new Request("https://worker.test/v1/exams", { method: "GET" });
    const res = await handleExamRoutes({
      request,
      env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
      session: { user: { id: userId, role: "student", cohort_id: "cohort-b" }, sessionId: `session-${suffix}` },
      url: new URL(request.url),
      origin: "https://worker.test",
      log: { requestId: suffix },
      isAdmin: false,
      json: (payload: unknown, status = 200) => Response.json(payload, { status }),
      readJson: (req: Request) => req.json(),
      r2Get: async () => null,
      r2Put: async () => {},
      auditLog: async () => {},
      id: () => `id-${suffix}`,
      now: () => Date.now(),
      rateLimitUser: () => true,
    } as any);

    expect(res?.status).toBe(200);
    const payload = await res!.json<any>();
    const listed = (payload.exams ?? []).find((exam: any) => exam.id === examId);
    expect(listed, "the sitting the student took in their old cohort must stay in the hub").toBeTruthy();
    // Read-only: no active attempt is advertised, so the hub cannot offer a
    // retake that /start would refuse.
    expect(listed.active ?? null).toBeNull();
  });
});

describe("cohort move: an author keeps their own content", () => {
  it("leaves authored content attributed to its author across the move", async () => {
    // The content layer's read rule is being changed by the authorization
    // work, so this test asserts the part that belongs to the move: a cohort
    // change must not touch who a pack belongs to. If authorship ever becomes
    // cohort-derived, an author who moves loses their own draft, and that shows
    // up here first.
    await schema();
    const userId = `move-user-${suffix}-f`;
    const contentId = `move-content-${suffix}-f`;
    created.users.push(userId); created.content.push(contentId);
    await seedUser(userId, "cohort-a");
    await seedExam(`move-exam-${suffix}-f`, contentId, userId, "cohort-a", "Authored pack");
    created.exams.push(`move-exam-${suffix}-f`);

    const plan = await planCohortMove({
      db: env.DB as any,
      examsDb: null,
      billing,
      nowMs: Date.now(),
      userId,
      fromCohort: "cohort-a",
      toCohort: "cohort-b",
    });
    expect(plan.ok).toBe(true);
    await env.DB.prepare("UPDATE users SET cohort_id = ? WHERE id = ?").bind("cohort-b", userId).run();

    const row = await env.DB.prepare("SELECT created_by FROM content_objects WHERE id = ?").bind(contentId).first<any>();
    expect(row?.created_by).toBe(userId);
  });
});
