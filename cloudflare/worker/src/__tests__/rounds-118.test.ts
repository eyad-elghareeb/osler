/**
 * Round 118: an exam edit must land on the exam it read.
 *
 * PATCH /v1/admin/exams/:id (the panel door, and MCP update_exam,
 * which forwards to this same route) fills every absent field from
 * the row it read — absent duration keeps the stored duration, absent
 * cohortId keeps the cohort, absent title keeps the title — then
 * wrote all of it back with a bare UPDATE ... WHERE id = ?, and a
 * second bare UPDATE for folderId. An edit landing between the read
 * and the write was overwritten by the stale snapshot:
 *
 * - a title-only edit racing another admin lengthening the exam and
 *   moving it to another cohort restored the old duration and moved
 *   it back, answering ok;
 * - an edit racing a convert landed on the converted exam and, the
 *   snapshot status still reading 'active', queued a fresh push
 *   announcement for an exam students can no longer start;
 * - a folder-only re-filing racing a cohort move filed the moved
 *   exam into a folder of the cohort it just left;
 * - an edit racing a delete wrote zero rows, audited the edit,
 *   queued the announcement, then threw reading the gone row back.
 *
 * The write is now guarded on the snapshot it read (every config
 * column it rewrites, plus folder, status and updated_at); a row
 * that moved under it changes zero rows and the edit refuses with
 * 409 exam_changed — nothing written, no audit, no announcement.
 * A config edit that also re-files is one statement, so the folder
 * move cannot land after the config half refused.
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
const folderId = `folder-${suffix}`;
const audits: string[] = [];

function ctxFor(body: unknown, examsDb: unknown) {
  const request = new Request(`https://worker.test/v1/admin/exams/${examId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    request,
    env: {
      ...env,
      EXAMS_DB: examsDb,
      JWT_SECRET: "test-jwt-secret",
      // Configured, so a stale edit really would queue an announcement.
      VAPID_PUBLIC_KEY: "test-public",
      VAPID_PRIVATE_KEY: "test-private",
    } as any,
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

/** Real EXAMS_DB, except the first UPDATE exams run first lets the
 *  racing edit land — the exact interleaving the guard must survive. */
function racedDb(race: () => Promise<void>) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (!raced && /^UPDATE exams SET /i.test(sql.trim())) {
        raced = true;
        await race();
      }
      return stmt.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(env.EXAMS_DB.prepare(sql), sql),
    batch: (stmts: any[]) => (env.EXAMS_DB as any).batch(stmts.map((s) => s.__stmt ?? s)),
  } as any;
}

async function seed() {
  audits.length = 0;
  await ensureExamSchema(env as any);
  const opensAt = Date.now() + 3_600_000;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS push_events (
       event_key TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
       body TEXT NOT NULL, navigate TEXT NOT NULL, cohort_id TEXT,
       created_at INTEGER NOT NULL, sent_at INTEGER, claimed_at INTEGER,
       claim_token TEXT)`,
  ).run();
  await env.DB.prepare("DELETE FROM push_events WHERE event_key = ?").bind(`exam:${examId}`).run();
  await env.EXAMS_DB.prepare(
    `INSERT OR REPLACE INTO exam_folders (id, cohort_id, parent_id, name, position, created_by, created_at, updated_at)
     VALUES (?, 'default', NULL, 'Rounds 118', 0, ?, 1000, 1000)`,
  ).bind(folderId, adminId).run();
  await env.EXAMS_DB.prepare(
    `INSERT OR REPLACE INTO exams (id, content_id, title, duration_minutes, attempts_policy, max_attempts,
       available_from, available_until, release_policy, release_at, notify_email, show_answers,
       passing_percent, shuffle_questions, shuffle_choices, question_count, language, folder_id,
       cohort_id, status, created_by, created_at, updated_at)
     VALUES (?, ?, 'Rounds 118', 30, 'single', NULL, ?, ?, 'manual', NULL, 1, 'score_only',
       50, 1, 0, 7, 'en', NULL, 'default', 'active', ?, 1000, 1000)`,
  ).bind(examId, contentId, opensAt, opensAt + 7_200_000, adminId).run();
}

const examRow = () =>
  env.EXAMS_DB.prepare(
    "SELECT title, duration_minutes, cohort_id, folder_id, status FROM exams WHERE id = ?",
  ).bind(examId).first<any>();
const announcement = () =>
  env.DB.prepare("SELECT event_key FROM push_events WHERE event_key = ?")
    .bind(`exam:${examId}`).first<any>();

async function patch(body: unknown, db: unknown) {
  const res = await handleExamAdminRoutes(ctxFor(body, db));
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

beforeEach(seed);
afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exam_folders WHERE id = ?").bind(folderId).run();
  await env.DB.prepare("DELETE FROM push_events WHERE event_key = ?").bind(`exam:${examId}`).run();
});

describe("exam PATCH must land on the exam it read", () => {
  it("a title-only edit racing a duration + cohort edit does not restore the snapshot", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare(
        "UPDATE exams SET title = 'Racing title', duration_minutes = 90, cohort_id = 'batch-62', updated_at = 2000 WHERE id = ?",
      ).bind(examId).run();
    });
    const res = await patch({ title: "Stale rename" }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("exam_changed");
    const row = await examRow();
    expect(row.title).toBe("Racing title");
    expect(row.duration_minutes).toBe(90);
    expect(row.cohort_id).toBe("batch-62");
    expect(audits).toEqual([]);
    expect(await announcement()).toBeNull();
  });

  it("an edit racing a convert refuses and queues no announcement", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare(
        "UPDATE exams SET status = 'converted', converted_at = 2000, updated_at = 2000 WHERE id = ?",
      ).bind(examId).run();
    });
    const res = await patch({ durationMinutes: 45 }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("exam_changed");
    const row = await examRow();
    expect(row.status).toBe("converted");
    expect(row.duration_minutes).toBe(30);
    expect(audits).toEqual([]);
    expect(await announcement()).toBeNull();
  });

  it("a folder-only re-filing racing a cohort move does not file it in the old cohort's folder", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare(
        "UPDATE exams SET cohort_id = 'batch-62', updated_at = 2000 WHERE id = ?",
      ).bind(examId).run();
    });
    const res = await patch({ folderId }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("exam_changed");
    const row = await examRow();
    expect(row.cohort_id).toBe("batch-62");
    expect(row.folder_id).toBeNull();
    expect(audits).toEqual([]);
  });

  it("an edit racing a delete refuses instead of auditing and announcing a gone exam", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
    });
    const res = await patch({ title: "Stale rename" }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("exam_changed");
    expect(await examRow()).toBeNull();
    expect(audits).toEqual([]);
    expect(await announcement()).toBeNull();
  });

  it("an unraced edit that also re-files lands both halves", async () => {
    const res = await patch({ title: "Renamed", folderId }, env.EXAMS_DB);
    expect(res.status).toBe(200);
    const row = await examRow();
    expect(row.title).toBe("Renamed");
    expect(row.folder_id).toBe(folderId);
    expect(row.duration_minutes).toBe(30);
    expect(row.cohort_id).toBe("default");
    expect(audits).toEqual(["exam_update"]);
  });

  it("an unraced folder-only re-filing lands and leaves the config alone", async () => {
    const res = await patch({ folderId }, env.EXAMS_DB);
    expect(res.status).toBe(200);
    const row = await examRow();
    expect(row.folder_id).toBe(folderId);
    expect(row.title).toBe("Rounds 118");
    expect(row.duration_minutes).toBe(30);
    expect(row.cohort_id).toBe("default");
  });
});
