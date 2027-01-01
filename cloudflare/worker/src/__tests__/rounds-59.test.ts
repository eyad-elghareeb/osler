/**
 * Round 59: fractional pages that read as an empty bank, a folder move
 * that out-nests the depth cap, and pre-auth OAuth clients no sweep
 * ever pruned.
 *
 * 1. The question-bank question lists (admin and student), the admin
 *    question-quality list and the qbank-analysis flags list clamped
 *    page/limit with `Math.min(max, Math.max(1, Number(x) || def))` —
 *    the expression clampInt replaced elsewhere. A fractional value
 *    survived into `LIMIT ? OFFSET ?`, SQLite answered "datatype
 *    mismatch", and the admin list's catch reported an empty bank
 *    while the student list answered 503. `?page=1e999` is Infinity
 *    and took the same path.
 * 2. Exam folders nest at most 5 levels, enforced at create. The move
 *    (PATCH) checked only the new parent's depth, not the moved
 *    subtree's height, so moving a 4-deep tree under a depth-4 folder
 *    built depth 8 — past the cap every other door enforces.
 * 4. Decided access requests (name, email, free-text note) were kept
 *    forever; the sweep now prunes them 180 days after the decision,
 *    pending rows never.
 * 3. Dynamic OAuth client registration is pre-auth (60/min/IP, a row
 *    of up to ~20KB of redirect URIs per call) and mcp_oauth_clients
 *    was never pruned: registrations that never completed a consent
 *    accumulated forever. A client that did authorize is kept — the
 *    token its grant minted is the durable evidence, the same record
 *    the consent page's first-time check reads.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import {
  handleQuestionBankRoutes,
  handleQuestionBankStudentRoutes,
  ensureQuestionBankSchema,
} from "../question-banks";
import { ensureExamSchema, handleExamAdminRoutes } from "../exams";
import { cleanupStale } from "../cron";
import { __setWorkerPlanForTests } from "../worker-plan";

const suffix = crypto.randomUUID().slice(0, 8);
const BANK_ADMIN = `bank-admin-${suffix}`;

function bankCtx(request: Request) {
  return {
    request, env: testEnv, url: new URL(request.url), origin: "https://worker.test",
    log: { requestId: suffix }, isAdmin: true, userId: BANK_ADMIN,
    json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
    readJson: (req: Request) => req.json(), auditLog: async () => {},
    now: () => Date.now(), newId: () => `qb-${crypto.randomUUID()}`,
    cohort: "default", cohortDefault: "default",
  } as any;
}

async function bankRoute(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await handleQuestionBankRoutes(bankCtx(request));
  return { status: res?.status ?? 0, json: await res?.json().catch(() => null) as any };
}

async function studentBankRoute(path: string) {
  const request = new Request(`https://worker.test${path}`);
  const res = await handleQuestionBankStudentRoutes(bankCtx(request));
  return { status: res?.status ?? 0, json: await res?.json().catch(() => null) as any };
}

function examCtx(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    request,
    env: { ...testEnv, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: BANK_ADMIN, role: "admin" }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix, info() {}, warn() {}, error() {} },
    isAdmin: true,
    json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async () => null,
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `folder-${crypto.randomUUID()}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
    waitUntil: () => {},
  } as any;
}

async function examRoute(method: string, path: string, body?: unknown) {
  const res = await handleExamAdminRoutes(examCtx(method, path, body));
  return { status: res?.status ?? 0, json: await res?.json().catch(() => null) as any };
}

describe("round 59", () => {
  beforeAll(async () => {
    await ensureQuestionBankSchema(testEnv.DB);
    await testEnv.DB.prepare("DELETE FROM question_banks WHERE created_by = ?").bind(BANK_ADMIN).run();
    await ensureExamSchema(testEnv as any);
  });

  it("fractional or infinite page/limit refuse, not an empty bank (round 99)", async () => {
    const tableName = `bank_page_${suffix}`;
    const created = await bankRoute("POST", "/v1/admin/question-banks", { slug: `page-${suffix}`, name: "Page", tableName });
    expect(created.status).toBe(201);
    const bankId = created.json.bank?.id ?? created.json.id;
    expect(bankId).toBeTruthy();
    for (let i = 0; i < 5; i++) {
      await testEnv.DB.prepare(
        `INSERT INTO ${tableName} (id, stem, options, correct, status, created_at, updated_at) VALUES (?, ?, '[]', '[]', 'published', ?, ?)`,
      ).bind(`q-${suffix}-${i}`, `stem ${i}`, Date.now() + i, Date.now() + i).run();
    }
    await testEnv.DB.prepare("UPDATE question_banks SET status = 'open' WHERE id = ?").bind(bankId).run();

    // Round 59 floored these into a whole window so they could not
    // read as an empty bank; round 99 refuses them outright, the
    // same contract as every other window door. Canonical spellings
    // keep reading exactly the window asked for.
    const admin = await bankRoute("GET", `/v1/admin/question-banks/${bankId}/questions?page=1.9&limit=2.9`);
    expect(admin.status).toBe(400);

    const student = await studentBankRoute(`/v1/question-banks/${bankId}/questions?page=2.9&limit=2.9`);
    expect(student.status).toBe(400);

    const infinite = await bankRoute("GET", `/v1/admin/question-banks/${bankId}/questions?page=1e999&limit=1e999`);
    expect(infinite.status).toBe(400);

    const canonical = await bankRoute("GET", `/v1/admin/question-banks/${bankId}/questions?page=1&limit=2`);
    expect(canonical.status).toBe(200);
    expect(canonical.json.total).toBe(5);
    expect(canonical.json.page).toBe(1);
    expect(canonical.json.limit).toBe(2);
    expect(canonical.json.questions).toHaveLength(2);
  });

  it("moving a folder tree cannot nest past the depth cap", async () => {
    const mk = async (name: string, parentId?: string) => {
      const res = await examRoute("POST", "/v1/admin/exams/folders", { name: `${name}-${suffix}`, parentId: parentId ?? null });
      expect(res.status, name).toBe(201);
      return res.json.folder.id as string;
    };
    // A depth-4 chain to move under, and a 4-deep tree to move.
    const a1 = await mk("a1");
    const a2 = await mk("a2", a1);
    const a3 = await mk("a3", a2);
    const a4 = await mk("a4", a3);
    const b1 = await mk("b1");
    const b2 = await mk("b2", b1);
    const b3 = await mk("b3", b2);
    await mk("b4", b3);

    // b1 under a4 would put b4 at depth 8; the cap is 5.
    const refused = await examRoute("PATCH", `/v1/admin/exams/folders/${b1}`, { parentId: a4 });
    expect(refused.status).toBe(400);
    const row = await testEnv.EXAMS_DB.prepare("SELECT parent_id FROM exam_folders WHERE id = ?").bind(b1).first<any>();
    expect(row.parent_id).toBeNull();

    // b1 under a1 puts b4 at exactly depth 5: allowed.
    const allowed = await examRoute("PATCH", `/v1/admin/exams/folders/${b1}`, { parentId: a1 });
    expect(allowed.status).toBe(200);
    expect(allowed.json.folder.parentId).toBe(a1);
  });

  it("the cron sweep prunes never-authorized OAuth clients and keeps used ones", async () => {
    const db = testEnv.DB;
    __setWorkerPlanForTests(false, 0);
    for (const ddl of [
      `CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, expires_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS auth_handoffs (id TEXT PRIMARY KEY, expires_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS password_reset_tokens (id TEXT PRIMARY KEY, expires_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS email_verify_tokens (id TEXT PRIMARY KEY, expires_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS login_codes (id TEXT PRIMARY KEY, expires_at INTEGER, created_at INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires_at INTEGER, revoked_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS refresh_tokens (id TEXT PRIMARY KEY, expires_at INTEGER, revoked_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS login_failures (identifier TEXT, ip TEXT, locked_until INTEGER, PRIMARY KEY (identifier, ip))`,
      `CREATE TABLE IF NOT EXISTS admin_audit (id TEXT PRIMARY KEY, row_hash TEXT, created_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS email_log (id TEXT PRIMARY KEY, created_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (code_hash TEXT PRIMARY KEY, client_id TEXT, user_id TEXT, scope TEXT, redirect_uri TEXT, code_challenge TEXT, expires_at INTEGER, created_at INTEGER, used_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS mcp_oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT, redirect_uris TEXT, created_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, last_used_at INTEGER, expires_at INTEGER, revoked_at INTEGER)`,
    ]) await db.prepare(ddl).run();

    const t = Date.now();
    const old = t - 100 * 86_400_000;
    const seed = async (id: string, name: string, createdAt: number) => {
      await db.prepare("DELETE FROM mcp_oauth_clients WHERE client_id = ?").bind(id).run();
      await db.prepare("INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, '[]', ?)")
        .bind(id, name, createdAt).run();
    };
    await seed(`stale-${suffix}`, `Stale ${suffix}`, old);
    await seed(`used-${suffix}`, `Used ${suffix}`, old);
    await seed(`fresh-${suffix}`, `Fresh ${suffix}`, t);
    await db.prepare("DELETE FROM api_tokens WHERE id = ?").bind(`tok-${suffix}`).run();
    await db.prepare("INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, scopes, created_at) VALUES (?, ?, ?, 'osler_mcp_x', ?, 'student', ?)")
      .bind(`tok-${suffix}`, BANK_ADMIN, `MCP · Used ${suffix}`, `hash-${suffix}`, old).run();

    // Hour 00 UTC: the 6h slow prune runs.
    await cleanupStale({ DB: db } as any, Date.UTC(2026, 11, 27, 0));
    const rows = await db.prepare("SELECT client_id FROM mcp_oauth_clients WHERE client_id LIKE ? ORDER BY client_id")
      .bind(`%${suffix}`).all<any>();
    expect((rows.results ?? []).map((r: any) => r.client_id)).toEqual([`fresh-${suffix}`, `used-${suffix}`]);
  });

  it("the cron sweep prunes decided access requests past 180 days, keeps pending", async () => {
    const db = testEnv.DB;
    __setWorkerPlanForTests(false, 0);
    await db.prepare(`CREATE TABLE IF NOT EXISTS access_requests (id TEXT PRIMARY KEY, name TEXT, email TEXT, note TEXT, status TEXT, created_at INTEGER, decided_at INTEGER, decided_by TEXT, invite_id TEXT, cohort_id TEXT)`).run();
    const t = Date.now();
    const seed = async (id: string, status: string, decidedAt: number | null) => {
      await db.prepare("DELETE FROM access_requests WHERE id = ?").bind(id).run();
      await db.prepare("INSERT INTO access_requests (id, name, email, note, status, created_at, decided_at) VALUES (?, 'Asker', ?, 'note', ?, ?, ?)")
        .bind(id, `${id}@example.com`, status, t - 200 * 86_400_000, decidedAt).run();
    };
    await seed(`ar-old-denied-${suffix}`, "denied", t - 181 * 86_400_000);
    await seed(`ar-old-approved-${suffix}`, "approved", t - 181 * 86_400_000);
    await seed(`ar-recent-${suffix}`, "denied", t - 10 * 86_400_000);
    await seed(`ar-pending-${suffix}`, "pending", null);
    await cleanupStale({ DB: db } as any, Date.UTC(2026, 11, 27, 0));
    const rows = await db.prepare("SELECT id FROM access_requests WHERE id LIKE ? ORDER BY id")
      .bind(`ar-%${suffix}`).all<any>();
    expect((rows.results ?? []).map((r: any) => r.id)).toEqual([`ar-pending-${suffix}`, `ar-recent-${suffix}`]);
  });

  it("the cron sweep hard-deletes support rows soft-deleted past 30 days", async () => {
    const db = testEnv.DB;
    __setWorkerPlanForTests(false, 0);
    for (const ddl of [
      `CREATE TABLE IF NOT EXISTS support_threads (id TEXT PRIMARY KEY, status TEXT, deleted_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS support_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, deleted_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS support_tickets (id TEXT PRIMARY KEY, status TEXT, deleted_at INTEGER)`,
    ]) await db.prepare(ddl).run();
    const t = Date.now();
    const old = t - 31 * 86_400_000;
    const seed = async (table: string, id: string, deletedAt: number | null, extra = "") => {
      await db.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
      await db.prepare(`INSERT INTO ${table} (id, ${extra}deleted_at) VALUES (?, ${extra ? "'resolved', " : ""}?)`).bind(id, deletedAt).run();
    };
    await seed("support_threads", `st-old-${suffix}`, old, "status, ");
    await seed("support_threads", `st-recent-${suffix}`, t - 86_400_000, "status, ");
    await seed("support_threads", `st-live-${suffix}`, null, "status, ");
    await seed("support_tickets", `stk-old-${suffix}`, old, "status, ");
    await seed("support_tickets", `stk-live-${suffix}`, null, "status, ");
    for (const [id, thread] of [[`sm-old-${suffix}`, `st-old-${suffix}`], [`sm-live-${suffix}`, `st-live-${suffix}`]] as const) {
      await db.prepare("DELETE FROM support_messages WHERE id = ?").bind(id).run();
      await db.prepare("INSERT INTO support_messages (id, thread_id, message) VALUES (?, ?, 'body')").bind(id, thread).run();
    }
    await cleanupStale({ DB: db } as any, Date.UTC(2026, 11, 27, 0));
    const ids = async (table: string, prefix: string) => {
      const rows = await db.prepare(`SELECT id FROM ${table} WHERE id LIKE ? ORDER BY id`).bind(`${prefix}%${suffix}`).all<any>();
      return (rows.results ?? []).map((r: any) => r.id);
    };
    expect(await ids("support_threads", "st-")).toEqual([`st-live-${suffix}`, `st-recent-${suffix}`]);
    expect(await ids("support_tickets", "stk-")).toEqual([`stk-live-${suffix}`]);
    expect(await ids("support_messages", "sm-")).toEqual([`sm-live-${suffix}`]);
  });

  it("the cron sweep prunes closed voice sessions past 90 days, keeps live", async () => {
    const db = testEnv.DB;
    __setWorkerPlanForTests(false, 0);
    await db.prepare(`CREATE TABLE IF NOT EXISTS ai_voice_sessions (id TEXT PRIMARY KEY, user_id TEXT, started_at INTEGER, closed_at INTEGER)`).run();
    const t = Date.now();
    for (const [id, closedAt] of [[`vs-old-${suffix}`, t - 91 * 86_400_000], [`vs-recent-${suffix}`, t - 86_400_000], [`vs-live-${suffix}`, null]] as const) {
      await db.prepare("DELETE FROM ai_voice_sessions WHERE id = ?").bind(id).run();
      await db.prepare("INSERT INTO ai_voice_sessions (id, user_id, started_at, closed_at) VALUES (?, 'u1', ?, ?)")
        .bind(id, t - 100 * 86_400_000, closedAt).run();
    }
    await cleanupStale({ DB: db } as any, Date.UTC(2026, 11, 27, 0));
    const rows = await db.prepare("SELECT id FROM ai_voice_sessions WHERE id LIKE ? ORDER BY id").bind(`vs-%${suffix}`).all<any>();
    expect((rows.results ?? []).map((r: any) => r.id)).toEqual([`vs-live-${suffix}`, `vs-recent-${suffix}`]);
  });

  it("the cron sweep prunes decided semester requests past 180 days, keeps pending", async () => {
    const db = testEnv.DB;
    __setWorkerPlanForTests(false, 0);
    await db.prepare(`CREATE TABLE IF NOT EXISTS semester_requests (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, status TEXT, created_at INTEGER, decided_at INTEGER, decided_by TEXT)`).run();
    const t = Date.now();
    for (const [id, status, decidedAt] of [[`sr-old-${suffix}`, "rejected", t - 181 * 86_400_000], [`sr-recent-${suffix}`, "approved", t - 86_400_000], [`sr-pending-${suffix}`, "pending", null]] as const) {
      await db.prepare("DELETE FROM semester_requests WHERE id = ?").bind(id).run();
      await db.prepare("INSERT INTO semester_requests (id, user_id, cohort_id, semester_id, status, created_at, decided_at) VALUES (?, 'u1', 'c1', 's1', ?, ?, ?)")
        .bind(id, status, t - 200 * 86_400_000, decidedAt).run();
    }
    await cleanupStale({ DB: db } as any, Date.UTC(2026, 11, 27, 0));
    const rows = await db.prepare("SELECT id FROM semester_requests WHERE id LIKE ? ORDER BY id").bind(`sr-%${suffix}`).all<any>();
    expect((rows.results ?? []).map((r: any) => r.id)).toEqual([`sr-pending-${suffix}`, `sr-recent-${suffix}`]);
  });

  it("the cron sweep prunes analysis checks of runs done past 90 days, keeps live runs", async () => {
    const db = testEnv.DB;
    __setWorkerPlanForTests(false, 0);
    await db.prepare(`CREATE TABLE IF NOT EXISTS qbank_analysis_runs (id TEXT PRIMARY KEY, status TEXT, finished_at INTEGER)`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS qbank_analysis_checks (run_id TEXT, question_id TEXT, tokens INTEGER, created_at INTEGER, PRIMARY KEY (run_id, question_id))`).run();
    const t = Date.now();
    for (const [run, status, finishedAt] of [[`qa-old-${suffix}`, "done", t - 91 * 86_400_000], [`qa-recent-${suffix}`, "done", t - 86_400_000], [`qa-live-${suffix}`, "paused", null]] as const) {
      await db.prepare("DELETE FROM qbank_analysis_checks WHERE run_id = ?").bind(run).run();
      await db.prepare("DELETE FROM qbank_analysis_runs WHERE id = ?").bind(run).run();
      await db.prepare("INSERT INTO qbank_analysis_runs (id, status, finished_at) VALUES (?, ?, ?)").bind(run, status, finishedAt).run();
      await db.prepare("INSERT INTO qbank_analysis_checks (run_id, question_id, tokens, created_at) VALUES (?, 'q1', 1, ?)").bind(run, t - 100 * 86_400_000).run();
    }
    await cleanupStale({ DB: db } as any, Date.UTC(2026, 11, 27, 0));
    const rows = await db.prepare("SELECT run_id FROM qbank_analysis_checks WHERE run_id LIKE ? ORDER BY run_id").bind(`qa-%${suffix}`).all<any>();
    expect((rows.results ?? []).map((r: any) => r.run_id)).toEqual([`qa-live-${suffix}`, `qa-recent-${suffix}`]);
  });
});
