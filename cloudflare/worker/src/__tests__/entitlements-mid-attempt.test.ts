import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applySyncPush, getDocument } from "../sync-store";
import { lapsedPlanFor } from "../ai";
import { ensureExamSchema, handleExamRoutes } from "../exams";
import { DEFAULT_PROTECTION, type BillingSettings } from "../entitlements";
import { __setWorkerPlanForTests } from "../worker-plan";

/* A plan that lapses or changes under a student mid-session.
 *
 * Two things must be true and neither was checked:
 *   1. Sitting an exam must not depend on billing. An attempt is gated by
 *      cohort and exam state; a lapse mid-attempt must not strand a paper the
 *      student has already started.
 *   2. A lapse must not make progress that is already stored unsyncable. The
 *      storage budget is a ceiling on GROWTH; a dataset that predates a
 *      smaller plan can still converge, it just cannot get bigger.
 */

const suffix = crypto.randomUUID();
const billing: BillingSettings = {
  plans: [{ id: "big", name: "Big", priceLabel: "", storageBytes: 200_000_000, aiAllowance: { tokensPerDay: 1000 } }],
  paidPacks: [],
  protection: DEFAULT_PROTECTION,
};

async function syncTables() {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, compressed INTEGER NOT NULL DEFAULT 0, raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))").run();
  await env.DB.prepare("ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS sync_document_snapshots (user_id TEXT NOT NULL, kind TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, kind))").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS entitlements (
    id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
    kind TEXT NOT NULL, item_key TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', note TEXT,
    granted_by TEXT, granted_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT
  )`).run();
}

const blob = (bytes: number) => ({ note: "a".repeat(bytes) });

async function push(userId: string, records: Record<string, unknown>, since = 0) {
  return applySyncPush(
    env as any,
    { id: userId, sync_shard: 1 } as any,
    { tracker: { records } },
    { sinceByKind: { tracker: since }, waitUntil: () => {} },
  );
}

describe("a plan that lapses under a student", () => {
  beforeEach(async () => {
    await syncTables();
  });

  afterEach(async () => {
    __setWorkerPlanForTests(false, 0);
  });

  it("does not make already-stored progress unsyncable, and still refuses growth", async () => {
    const userId = `lapse-user-${suffix}`;
    const grantId = `lapse-grant-${suffix}`;
    __setWorkerPlanForTests(true, 0, undefined, undefined, undefined, undefined, billing);
    await env.DB.prepare(`INSERT OR REPLACE INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at)
      VALUES (?, 'user', ?, 'plan', 'big', 'manual', ?)`).bind(grantId, userId, Date.now()).run();

    // Stored while the plan is live: a dataset far larger than the free budget.
    const first = await push(userId, { t1: blob(26_000_000) });
    expect(first.quota.limitBytes).toBe(200_000_000);
    expect(first.quota.usedBytes).toBeGreaterThan(25_600_000);

    // The plan lapses: the same rows, a budget 8x smaller than what is stored.
    await env.DB.prepare("UPDATE entitlements SET revoked_at = ? WHERE id = ?").bind(Date.now(), grantId).run();

    // Re-pushing the same document changes nothing about its size. That must
    // still converge: a billing change is not a reason to freeze a student's
    // progress out of the server.
    const unchanged = await push(userId, { t1: blob(26_000_000) }, first.response.tracker.updatedAt);
    expect(unchanged.quota.limitBytes).toBe(25_600_000);
    // The push response is only the snapshot token; the stored document
    // itself is read back to prove the oversized dataset survived intact.
    expect(unchanged.response.tracker.updatedAt).toBe(first.response.tracker.updatedAt);
    const stored = await getDocument(env as any, { id: userId, sync_shard: 1 } as any, "tracker");
    expect(stored.records.t1).toBeTruthy();

    // Growth beyond what is already stored is still refused, with the real
    // ceiling in the message rather than the smaller nominal one.
    const growth = await push(userId, { t1: blob(26_000_000), t2: blob(20_000_000) }, unchanged.response.tracker.updatedAt)
      .then(() => null, (error) => error as any);
    expect(growth?.status).toBe(413);
    // Both numbers, and what to do. Printing only the effective ceiling read as
    // though the larger figure were the student's allowance.
    expect(growth.payload.planLimit).toBe(25_600_000);
    expect(growth.payload.usedBytes).toBeGreaterThanOrEqual(26_000_000);
    expect(growth.payload.error).toContain("Your plan allows 25.6MB");
    expect(growth.payload.error).toContain("this account holds");
    expect(growth.payload.error).toContain("remove data to shrink it");

    await env.DB.batch([
      env.DB.prepare("DELETE FROM progress_documents WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM sync_document_snapshots WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM entitlements WHERE id = ?").bind(grantId),
    ]);
  }, 60_000);
});

describe("an exam attempt does not consult billing", () => {
  it("starts and submits with billing configured and no grant at all", async () => {
    const userId = `billing-exam-${suffix}`;
    const examId = `billing-exam-${suffix}`;
    const contentId = `billing-content-${suffix}`;
    const now = Date.now();
    __setWorkerPlanForTests(true, 0, undefined, undefined, undefined, undefined, billing);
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
    await env.DB.prepare(`INSERT OR REPLACE INTO users (id, username, display_name, password_hash, password_salt, role, created_at, updated_at, cohort_id)
      VALUES (?, ?, 'Billing test', 'hash', 'salt', 'student', ?, ?, 'default')`).bind(userId, userId, now, now).run();
    await env.DB.prepare(`INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
      VALUES (?, ?, 'exam', 'Billing test', ?, ?, ?)`).bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
    await env.EXAMS_DB.prepare(`INSERT OR REPLACE INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id)
      VALUES (?, ?, 'Billing test', 30, 'active', ?, ?, ?, 'default')`).bind(examId, contentId, userId, now, now).run();

    const call = async (method: string, path: string, body?: unknown) => {
      const request = new Request(`https://worker.test${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return handleExamRoutes({
        request,
        env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
        session: { user: { id: userId, role: "student", cohort_id: "default" }, sessionId: `session-${suffix}` },
        url: new URL(request.url),
        origin: "https://worker.test",
        log: { requestId: suffix },
        isAdmin: false,
        json: (payload: unknown, status = 200) => Response.json(payload, { status }),
        readJson: (req: Request) => req.json(),
        r2Get: async () => JSON.stringify({ questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1 }] }),
        r2Put: async () => {},
        auditLog: async () => {},
        id: () => `attempt-${suffix}`,
        now: () => Date.now(),
        rateLimitUser: () => true,
      } as any);
    };

    const started = await call("POST", `/v1/exams/${examId}/start`);
    expect(started?.status).toBe(201);
    const attemptId = (await started!.json<any>()).attempt.id;

    // No plan, no grant, nothing: the paper still gets submitted.
    const submitted = await call("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 1 } });
    expect(submitted?.status).toBe(200);

    await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
    await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
    await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
  }, 30_000);
});

describe("the AI refusal when a plan ended", () => {
  it("names the plan that lapsed instead of reporting a bare limit", async () => {
    const userId = `lapsed-ai-${suffix}`;
    const grantId = `lapsed-ai-grant-${suffix}`;
    await syncTables();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, display_name TEXT NOT NULL, password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      cohort_id TEXT
    )`).run();
    const now = Date.now();
    await env.DB.prepare(`INSERT OR REPLACE INTO users (id, username, display_name, password_hash, password_salt, role, created_at, updated_at, cohort_id)
      VALUES (?, ?, 'Lapsed', 'hash', 'salt', 'student', ?, ?, 'default')`).bind(userId, userId, now, now).run();
    __setWorkerPlanForTests(true, 0, undefined, undefined, undefined, undefined, billing);

    // A live plan: nothing has ended, so the refusal stays a plain limit.
    await env.DB.prepare(`INSERT OR REPLACE INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at, expires_at)
      VALUES (?, 'user', ?, 'plan', 'big', 'manual', ?, ?)`).bind(grantId, userId, now, now + 86_400_000).run();
    expect(await lapsedPlanFor(env as any, userId)).toBeNull();

    // The same row once its end date has passed: the plan is named.
    await env.DB.prepare("UPDATE entitlements SET expires_at = ? WHERE id = ?").bind(now - 86_400_000, grantId).run();
    const lapse = await lapsedPlanFor(env as any, userId);
    expect(lapse).toMatchObject({ id: "big", name: "Big" });
    expect(lapse?.endedAt).toBe(now - 86_400_000);

    await env.DB.prepare("DELETE FROM entitlements WHERE id = ?").bind(grantId).run();
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
  }, 30_000);
});
