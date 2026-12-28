/**
 * Round 134: an exam delete must claim the exam it read, first.
 *
 * DELETE /v1/admin/exams/:id read the exam (the cohort check and the
 * audit title come from that snapshot), then deleted the attempts,
 * the question stats and finally the exam row — every statement
 * unguarded, the audit unconditional. It was the one exam write that
 * never claimed its snapshot: PATCH guards on the snapshot fields,
 * close/convert guard on status, the folder delete claims its tree.
 *
 * - an exam moved to another cohort in the window was deleted by a
 *   batch admin whose scope no longer covered it, on the stale
 *   snapshot's say-so; an edit or a convert in the window was
 *   likewise deleted unseen, the audit naming the old title;
 * - a racing delete answered ok with a second audit row for a
 *   delete that landed nowhere.
 *
 * The exam row's own DELETE is now the claim, first: one statement
 * guarded on the snapshot title, cohort, folder, status and
 * updated_at (IS-compared, so NULLs match). Only a landed claim
 * purges attempts and stats and audits. A claim landing nowhere
 * re-reads: gone is 404, anything
 * that moved is 409 exam_changed, writing nothing.
 *
 * No new user-facing strings (the 409 carries the established
 * exam_changed code), so no Arabic translation is owed.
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
const audits: string[] = [];

function ctxFor(race: (() => Promise<void>) | null, raceOn: RegExp) {
  let raced = false;
  const runRace = async () => {
    if (race && !raced) {
      raced = true;
      await race();
    }
  };
  // The race lands in the window between the route's snapshot read
  // and the first DELETE the route attempts.
  const wrapDb = (db: any) => {
    const wrap = (stmt: any, sql: string): any => ({
      __stmt: stmt,
      bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
      first: (...a: unknown[]) => stmt.first(...a),
      all: (...a: unknown[]) => stmt.all(...a),
      run: async () => {
        if (raceOn.test(sql.trim())) await runRace();
        return stmt.run();
      },
    });
    return {
      prepare: (sql: string) => wrap(db.prepare(sql), sql),
      batch: (stmts: any[]) => db.batch(stmts.map((s) => s.__stmt ?? s)),
    } as any;
  };
  const request = new Request(`https://worker.test/v1/admin/exams/${examId}`, {
    method: "DELETE",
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
    r2Get: async () => null,
    r2Put: async () => {},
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
  await ensureExamSchema(env as any);
  await env.EXAMS_DB.prepare(
    `INSERT OR REPLACE INTO exams (id, content_id, title, duration_minutes, status, created_by,
       created_at, updated_at, release_policy, show_answers, notify_email, cohort_id)
     VALUES (?, ?, 'Rounds 134', 30, 'active', ?, 1000, 1000, 'manual', 'score_only', 0, 'default')`,
  ).bind(examId, contentId, adminId).run();
  await env.EXAMS_DB.prepare(
    `INSERT OR REPLACE INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at)
     VALUES (?, ?, ?, 1, 'submitted', 1000, 9999999)`,
  ).bind(attemptId, examId, `student-${suffix}`).run();
  await env.EXAMS_DB.prepare(
    `INSERT OR REPLACE INTO exam_question_stats (exam_id, question_id, attempts, correct, wrong, skipped, score_sum)
     VALUES (?, 'q1', 1, 1, 0, 0, 1)`,
  ).bind(examId).run();
}

const examRow = () =>
  env.EXAMS_DB.prepare("SELECT title, status, cohort_id FROM exams WHERE id = ?")
    .bind(examId).first<any>();
const attemptCount = async () =>
  Number((await env.EXAMS_DB.prepare("SELECT COUNT(*) AS n FROM exam_attempts WHERE exam_id = ?")
    .bind(examId).first<any>())?.n ?? 0);
const statsCount = async () =>
  Number((await env.EXAMS_DB.prepare("SELECT COUNT(*) AS n FROM exam_question_stats WHERE exam_id = ?")
    .bind(examId).first<any>())?.n ?? 0);

async function deleteExam(race: (() => Promise<void>) | null = null) {
  const res = await handleExamAdminRoutes(ctxFor(race, /^DELETE FROM /i));
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

beforeEach(seed);
afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exam_question_stats WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
});

describe("exam delete must claim the exam it read, first", () => {
  it("an exam edited in the window is not deleted unseen", async () => {
    const res = await deleteExam(async () => {
      await env.EXAMS_DB.prepare(
        "UPDATE exams SET title = 'Renamed in the window', updated_at = 2000 WHERE id = ?",
      ).bind(examId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("exam_changed");
    expect((await examRow()).title).toBe("Renamed in the window");
    expect(await attemptCount()).toBe(1);
    expect(await statsCount()).toBe(1);
    expect(audits).toEqual([]);
  });

  it("an exam moved to another cohort in the window is not deleted on the stale snapshot", async () => {
    const res = await deleteExam(async () => {
      await env.EXAMS_DB.prepare(
        "UPDATE exams SET cohort_id = 'batch-62', updated_at = 2000 WHERE id = ?",
      ).bind(examId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("exam_changed");
    expect((await examRow()).cohort_id).toBe("batch-62");
    expect(await attemptCount()).toBe(1);
    expect(await statsCount()).toBe(1);
    expect(audits).toEqual([]);
  });

  it("an exam converted in the window is not deleted unseen", async () => {
    const res = await deleteExam(async () => {
      await env.EXAMS_DB.prepare(
        "UPDATE exams SET status = 'converted', converted_at = 2000, updated_at = 2000 WHERE id = ?",
      ).bind(examId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("exam_changed");
    expect((await examRow()).status).toBe("converted");
    expect(await attemptCount()).toBe(1);
    expect(audits).toEqual([]);
  });

  it("a racing delete answers 404 without a second audit", async () => {
    const res = await deleteExam(async () => {
      await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
      await env.EXAMS_DB.prepare("DELETE FROM exam_question_stats WHERE exam_id = ?").bind(examId).run();
      await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
    });
    expect(res.status).toBe(404);
    expect(await examRow()).toBeNull();
    expect(audits).toEqual([]);
  });

  it("an unraced delete removes exam, attempts and stats with one audit", async () => {
    const res = await deleteExam();
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(await examRow()).toBeNull();
    expect(await attemptCount()).toBe(0);
    expect(await statsCount()).toBe(0);
    expect(audits).toEqual(["exam_delete"]);
  });
});
