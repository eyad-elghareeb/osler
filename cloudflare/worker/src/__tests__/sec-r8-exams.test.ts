import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureExamSchema, handleExamAdminRoutes, invalidateExamPackCache } from "../exams";

/**
 * Security round 8 — scheduling an exam around another cohort's pack.
 *
 * The create door checked the pack's cohort only when the column was
 * truthy (`if (obj.cohort_id && ...)`). A legacy pack whose cohort_id is
 * NULL/empty is the DEFAULT cohort's pack everywhere else (content.ts
 * resolves a missing cohort to DEFAULT_COHORT), so a batch-scoped admin
 * of cohort-b could schedule cohort-b students onto the default
 * cohort's exam pack — paper and answer key included — simply because
 * the row predated the cohort stamp. The pack's cohort must be resolved
 * the same way here and checked unconditionally.
 */

const suffix = crypto.randomUUID();
const contentId = `r8-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const packBody = JSON.stringify({
  questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1 }],
});

function ctxFor(actorPairs: unknown, cohort: string, body: unknown) {
  const request = new Request("https://worker.test/v1/admin/exams", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: `r8-admin-${suffix}`, role: "admin", cohort_id: cohort }, sessionId: `s-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: true,
    actorPairs,
    cohort,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async (_env: unknown, key: string) => (key === draftKey ? packBody : null),
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `r8-exam-${crypto.randomUUID()}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
    waitUntil: () => {},
  } as any;
}

const config = { contentId, durationMinutes: 30, attemptsPolicy: "single", releasePolicy: "manual" };

async function seedPack(cohortId: string | null) {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, language, cohort_id, semester_id, created_by, created_at, updated_at)
     VALUES (?, ?, 'exam', 'R8 pack', 'en', ?, NULL, ?, ?, ?)`,
  ).bind(contentId, `content/exam/${contentId}`, cohortId, `r8-admin-${suffix}`, now, now).run();
}

beforeEach(async () => {
  invalidateExamPackCache();
  await ensureExamSchema(env as any);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    language TEXT, cohort_id TEXT, semester_id TEXT,
    created_by TEXT, created_at INTEGER, updated_at INTEGER
  )`).run();
  await env.DB.prepare("ALTER TABLE content_objects ADD COLUMN cohort_id TEXT").run().catch(() => {});
  await env.DB.prepare("ALTER TABLE content_objects ADD COLUMN semester_id TEXT").run().catch(() => {});
});

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE content_id = ?").bind(contentId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("exam create resolves a legacy pack's cohort before the scope check", () => {
  it("refuses a cohort-b admin scheduling the default cohort's unstamped pack", async () => {
    await seedPack(null);
    const res = await handleExamAdminRoutes(
      ctxFor([{ cohortId: "cohort-b", semesterId: null }], "cohort-b", { ...config, cohortId: "cohort-b" }),
    );
    expect(res?.status).toBe(403);
    const row = await env.EXAMS_DB.prepare("SELECT COUNT(*) AS n FROM exams WHERE content_id = ?").bind(contentId).first<any>();
    expect(Number(row?.n ?? 0)).toBe(0);
  });

  it("refuses the same for an empty-string cohort stamp", async () => {
    await seedPack("  ");
    const res = await handleExamAdminRoutes(
      ctxFor([{ cohortId: "cohort-b", semesterId: null }], "cohort-b", { ...config, cohortId: "cohort-b" }),
    );
    expect(res?.status).toBe(403);
  });

  it("still lets the default cohort's admin schedule its unstamped pack", async () => {
    await seedPack(null);
    const res = await handleExamAdminRoutes(
      ctxFor([{ cohortId: "default", semesterId: null }], "default", { ...config, cohortId: "default" }),
    );
    expect(res?.status).toBe(201);
  });

  it("still lets a cohort-b admin schedule cohort-b's own pack", async () => {
    await seedPack("cohort-b");
    const res = await handleExamAdminRoutes(
      ctxFor([{ cohortId: "cohort-b", semesterId: null }], "cohort-b", { ...config, cohortId: "cohort-b" }),
    );
    expect(res?.status).toBe(201);
  });
});
