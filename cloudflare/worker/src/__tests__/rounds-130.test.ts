/**
 * Round 130: an exam convert must claim the exam before it writes.
 *
 * POST /v1/admin/exams/:id/convert read the exam, checked nobody was
 * mid-attempt, then rewrote the pack draft in R2 and flipped
 * content_objects.content_type — and only then claimed the exam with
 * the guarded status flip. A refusal from that flip therefore came
 * after the writes it was refusing:
 *
 * - two admins converting to different engines: the loser answered
 *   409 "already converted" but its draft rewrite and content_type
 *   had already landed, so the pack could end up the loser's engine
 *   under the winner's audit row;
 * - a student starting in the window (the start INSERT is guarded on
 *   status='active', which the convert had not yet changed) sat an
 *   exam that converted under them, past the attempts_in_progress
 *   refusal the route promises;
 * - an exam deleted in the window still had its draft rewritten and
 *   its content row retyped, then answered 409;
 * - an exam closed in the window converted anyway, on a snapshot the
 *   closer had already superseded.
 *
 * The status flip is now the claim, first: one UPDATE guarded on the
 * snapshot status and content_id and on no in-progress attempt
 * existing, so the start door and the convert door decide against
 * each other inside their writing statements. Only a landed claim
 * rewrites the draft and the content row; a claim that lands nowhere
 * re-reads to answer the refusal that is now true (gone 404,
 * converted 409, attempts in progress 409, anything else moved
 * exam_changed). A write failing after the claim rolls the claim
 * back to the snapshot status, so a retry is not stranded behind
 * "already converted" with an unconverted pack.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureExamSchema, handleExamAdminRoutes } from "../exams";

const suffix = crypto.randomUUID();
const adminId = `admin-${suffix}`;
const contentId = `content-${suffix}`;
const examId = `exam-${suffix}`;
const attemptId = `attempt-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const audits: string[] = [];
let draftBody = "";

const examDraft = () =>
  JSON.stringify({ type: "exam", examConfig: { durationMinutes: 30 }, questions: [] });

function ctxFor(targetType: string, race: (() => Promise<void>) | null, failPut = false) {
  let raced = false;
  const runRace = async () => {
    if (race && !raced) {
      raced = true;
      await race();
    }
  };
  // The race lands before whichever write the route attempts first —
  // the draft rewrite, the content-row flip or the exam claim — which
  // is exactly the window between the route's reads and its writes.
  const wrapDb = (db: any) => {
    const wrap = (stmt: any, sql: string): any => ({
      __stmt: stmt,
      bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
      first: (...a: unknown[]) => stmt.first(...a),
      all: (...a: unknown[]) => stmt.all(...a),
      run: async () => {
        if (/^UPDATE (exams|content_objects) SET /i.test(sql.trim())) await runRace();
        return stmt.run();
      },
    });
    return {
      prepare: (sql: string) => wrap(db.prepare(sql), sql),
      batch: (stmts: any[]) => db.batch(stmts.map((s) => s.__stmt ?? s)),
    } as any;
  };
  const request = new Request(`https://worker.test/v1/admin/exams/${examId}/convert`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ targetType }),
  });
  return {
    request,
    env: { ...env, DB: wrapDb(env.DB), EXAMS_DB: wrapDb(env.EXAMS_DB), JWT_SECRET: "test-secret" } as any,
    session: { user: { id: adminId, username: adminId, role: "admin" }, sessionId: "s" },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix, info() {}, warn() {}, error() {} },
    isAdmin: true,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async (_env: unknown, key: string) => (key === draftKey ? draftBody : null),
    r2Put: async (_env: unknown, key: string, text: string) => {
      await runRace();
      if (failPut) throw new Error("r2 unavailable");
      if (key === draftKey) draftBody = text;
    },
    auditLog: async (_env: unknown, _actor: unknown, action: string) => {
      audits.push(action);
    },
    id: () => `id-${suffix}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
    waitUntil: () => {},
  } as any;
}

async function seed() {
  audits.length = 0;
  draftBody = examDraft();
  await ensureExamSchema(env as any);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
     VALUES (?, ?, 'exam', 'Rounds 130', ?, 1000, 1000)`,
  ).bind(contentId, `content/exam/${contentId}`, adminId).run();
  await env.EXAMS_DB.prepare(
    `INSERT OR REPLACE INTO exams (id, content_id, title, duration_minutes, status, created_by,
       created_at, updated_at, release_policy, show_answers, notify_email, cohort_id)
     VALUES (?, ?, 'Rounds 130', 30, 'active', ?, 1000, 1000, 'manual', 'score_only', 0, 'default')`,
  ).bind(examId, contentId, adminId).run();
}

const examRow = () =>
  env.EXAMS_DB.prepare("SELECT status, converted_at FROM exams WHERE id = ?")
    .bind(examId).first<any>();
const contentType = async () =>
  (await env.DB.prepare("SELECT content_type FROM content_objects WHERE id = ?")
    .bind(contentId).first<any>())?.content_type ?? null;
const draftType = () => JSON.parse(draftBody).type;

async function convert(targetType: string, race: (() => Promise<void>) | null = null, failPut = false) {
  const res = await handleExamAdminRoutes(ctxFor(targetType, race, failPut));
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

beforeEach(seed);
afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE id = ?").bind(attemptId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("exam convert must claim the exam before it writes", () => {
  it("a convert racing another convert does not overwrite the winner's engine", async () => {
    const res = await convert("quiz", async () => {
      // The winning convert to 'bank' lands whole in the window.
      draftBody = JSON.stringify({ type: "bank", questions: [] });
      await env.DB.prepare("UPDATE content_objects SET content_type = 'bank' WHERE id = ?")
        .bind(contentId).run();
      await env.EXAMS_DB.prepare(
        "UPDATE exams SET status = 'converted', converted_at = 2000, updated_at = 2000 WHERE id = ?",
      ).bind(examId).run();
    });
    expect(res.status).toBe(409);
    expect(draftType()).toBe("bank");
    expect(await contentType()).toBe("bank");
    expect((await examRow()).status).toBe("converted");
    expect(audits).toEqual([]);
  });

  it("a student starting in the window keeps the exam unconverted", async () => {
    const res = await convert("quiz", async () => {
      await env.EXAMS_DB.prepare(
        `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at)
         VALUES (?, ?, ?, 1, 'in_progress', 2000, 9999999)`,
      ).bind(attemptId, examId, `student-${suffix}`).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("attempts_in_progress");
    expect((await examRow()).status).toBe("active");
    expect(draftType()).toBe("exam");
    expect(JSON.parse(draftBody).examConfig).toBeDefined();
    expect(await contentType()).toBe("exam");
    expect(audits).toEqual([]);
  });

  it("a convert racing a delete answers 404 and writes nothing", async () => {
    const res = await convert("quiz", async () => {
      await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
    });
    expect(res.status).toBe(404);
    expect(draftType()).toBe("exam");
    expect(await contentType()).toBe("exam");
    expect(audits).toEqual([]);
  });

  it("a convert racing a close refuses instead of converting the stale snapshot", async () => {
    const res = await convert("quiz", async () => {
      await env.EXAMS_DB.prepare(
        "UPDATE exams SET status = 'closed', closed_at = 2000, updated_at = 2000 WHERE id = ?",
      ).bind(examId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("exam_changed");
    expect((await examRow()).status).toBe("closed");
    expect(draftType()).toBe("exam");
    expect(await contentType()).toBe("exam");
    expect(audits).toEqual([]);
  });

  it("a draft write failing after the claim rolls the exam back for a retry", async () => {
    await expect(convert("bank", null, true)).rejects.toThrow("r2 unavailable");
    const row = await examRow();
    expect(row.status).toBe("active");
    expect(row.converted_at).toBeNull();
    expect(await contentType()).toBe("exam");
    expect(audits).toEqual([]);
  });

  it("an unraced convert lands the draft, the content row and the audit", async () => {
    const res = await convert("bank");
    expect(res.status).toBe(200);
    expect(res.json.contentType).toBe("bank");
    expect((await examRow()).status).toBe("converted");
    expect(draftType()).toBe("bank");
    expect(JSON.parse(draftBody).examConfig).toBeUndefined();
    expect(await contentType()).toBe("bank");
    expect(audits).toEqual(["exam_convert"]);
  });
});
