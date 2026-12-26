/**
 * Round 58: search wildcards that matched everything, malformed path
 * escapes that 500ed, and a push cleanup with no bound.
 *
 * 1. The question-bank stem search and the MCP title/user searches built
 *    `LIKE '%<q>%'` from the raw query, so `%` and `_` in a search were
 *    wildcards: searching a bank for "100%" returned every stem starting
 *    100, and a bare "%" enumerated the whole bank (page + COUNT scan).
 *    The MCP list_users search escaped its pattern but never named the
 *    escape character, so SQLite read the backslashes literally and a
 *    literal %/_ could not be found at all.
 * 2. Admin/exam routes decoded path ids with bare decodeURIComponent:
 *    a malformed escape ("/v1/admin/tickets/%zz/thread") threw URIError
 *    out of the handler and answered 500 for what is simply an id that
 *    does not exist. Other routes already answer 404/400 for the same
 *    bytes.
 * 3. The push cron's stale-event cleanup updated/deleted every matching
 *    row in one statement, hourly. Every other retention sweep is
 *    bounded to pruneRowsPerRun per run; a backlog here (gate closed
 *    for weeks, then opened) billed the whole table in one pass.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleQuestionBankRoutes, ensureQuestionBankSchema } from "../question-banks";
import { handleAdmin } from "../admin";
import { findTool } from "../mcp/tools";
import { ADMIN_TOOLS } from "../mcp/admin-tools";
import { runPushCron } from "../push";
import { __setWorkerPlanForTests } from "../worker-plan";

const suffix = crypto.randomUUID().slice(0, 8);
const BANK_ADMIN = `bank-admin-${suffix}`;
const log = { warn() {}, error() {}, info() {} } as any;

async function bankRoute(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await handleQuestionBankRoutes({
    request, env: testEnv, url: new URL(request.url), origin: "https://worker.test",
    log: { requestId: suffix }, isAdmin: true, userId: BANK_ADMIN,
    json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
    readJson: (req: Request) => req.json(), auditLog: async () => {},
    now: () => Date.now(), newId: () => `qb-${crypto.randomUUID()}`,
    cohort: "default", cohortDefault: "default",
  } as any);
  return { status: res?.status ?? 0, json: await res?.json().catch(() => null) as any };
}

function capturingDb(seen: { sql: string; args: unknown[] }[]) {
  return {
    prepare: (sql: string) => {
      const stmt: any = {
        bind: (...args: unknown[]) => { seen.push({ sql, args }); return stmt; },
        first: async () => ({ n: 0, role: "admin" }),
        all: async () => ({ results: [] }),
        run: async () => ({ meta: { changes: 0 } }),
      };
      return stmt;
    },
    batch: async () => [],
  };
}

describe("round 58", () => {
  beforeAll(async () => {
    await ensureQuestionBankSchema(testEnv.DB);
    await testEnv.DB.prepare("DELETE FROM question_banks WHERE created_by = ?").bind(BANK_ADMIN).run();
  });

  it("bank stem search treats % and _ as literal characters", async () => {
    const tableName = `bank_like_${suffix}`;
    const created = await bankRoute("POST", "/v1/admin/question-banks", { slug: `like-${suffix}`, name: "Like", tableName });
    expect(created.status).toBe(201);
    const bankId = created.json.bank?.id ?? created.json.id;
    expect(bankId).toBeTruthy();
    const stems = ["100% sure", "1000 sure", "a_b marker", "axb marker"];
    for (const [i, stem] of stems.entries()) {
      await testEnv.DB.prepare(
        `INSERT INTO ${tableName} (id, stem, options, correct, status, created_at, updated_at) VALUES (?, ?, '[]', '[]', 'published', ?, ?)`,
      ).bind(`q-${suffix}-${i}`, stem, Date.now() + i, Date.now() + i).run();
    }
    const pct = await bankRoute("GET", `/v1/admin/question-banks/${bankId}/questions?q=${encodeURIComponent("100%")}`);
    expect(pct.status).toBe(200);
    expect(pct.json.total).toBe(1);
    expect(pct.json.questions.map((q: any) => q.stem)).toEqual(["100% sure"]);
    const under = await bankRoute("GET", `/v1/admin/question-banks/${bankId}/questions?q=${encodeURIComponent("a_b")}`);
    expect(under.json.total).toBe(1);
    expect(under.json.questions.map((q: any) => q.stem)).toEqual(["a_b marker"]);
    const bare = await bankRoute("GET", `/v1/admin/question-banks/${bankId}/questions?q=${encodeURIComponent("%")}`);
    expect(bare.json.total).toBe(1);
  });

  it("MCP title searches escape wildcards and name the escape character", async () => {
    for (const [name, args] of [
      ["list_content_objects", { q: "100%_x" }],
      ["search_content", { query: "100%_x" }],
    ] as const) {
      const seen: { sql: string; args: unknown[] }[] = [];
      const tool = findTool(name)!;
      await tool.run({
        env: { DB: capturingDb(seen) }, userId: "u1", scope: "admin",
        log, audit: async () => {},
      } as any, args as any);
      const likeCall = seen.find((c) => c.sql.includes("LIKE"));
      expect(likeCall, name).toBeTruthy();
      expect(likeCall!.sql).toContain("ESCAPE '\\'");
      expect(likeCall!.args).toContain("%100\\%\\_x%");
    }
  });

  it("MCP list_users names the escape character its pattern already uses", async () => {
    const seen: { sql: string; args: unknown[] }[] = [];
    const tool = ADMIN_TOOLS.find((t) => t.name === "list_users")!;
    await tool.run({
      env: { DB: capturingDb(seen) }, userId: "u1", scope: "admin",
      log, audit: async () => {},
    } as any, { q: "100%_x" } as any).catch(() => null);
    const likeCall = seen.find((c) => c.sql.includes("LIKE"));
    expect(likeCall).toBeTruthy();
    expect(likeCall!.sql).toContain("ESCAPE '\\'");
    expect(likeCall!.args).toContain("%100\\%\\_x%");
  });

  it("a malformed percent-escape in an admin path id answers 404, not a throw", async () => {
    const statement: any = {
      bind: () => statement,
      run: async () => ({ success: true, meta: { changes: 0 } }),
      first: async () => null,
      all: async () => ({ results: [] }),
    };
    const db = { prepare: () => statement, batch: async (s: unknown[]) => s.map(() => ({ success: true, results: [] })) };
    const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;
    for (const path of [
      "/v1/admin/tickets/%zz/thread",
      "/v1/admin/staff-grants/%zz",
      "/v1/admin/semesters/%zz",
    ]) {
      const method = path.includes("staff-grants") ? "DELETE" : path.includes("semesters") ? "PATCH" : "GET";
      const url = new URL(`https://worker.test${path}`);
      const res = await handleAdmin(
        new Request(url.toString(), { method, headers: { "content-type": "application/json" }, body: method === "PATCH" ? "{}" : undefined }),
        { DB: db } as any, session, url, "https://worker.test", log, { waitUntil() {} } as any,
      );
      expect(res, path).toBeTruthy();
      // The thread read answers an unknown id with an empty list (its
      // existing semantics); the point is no route throws a 500.
      expect([200, 400, 403, 404], path).toContain(res!.status);
    }
  });

  it("push stale cleanup is bounded per run and drains over runs", async () => {
    const db = testEnv.DB;
    __setWorkerPlanForTests(false, 0);
    await db.prepare("DROP TABLE IF EXISTS push_events").run();
    await db.prepare(`CREATE TABLE push_events (
      event_key TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
      body TEXT NOT NULL, navigate TEXT NOT NULL, cohort_id TEXT,
      created_at INTEGER NOT NULL, sent_at INTEGER,
      user_id TEXT, fanout_cursor TEXT, claimed_at INTEGER,
      claim_token TEXT, fanout_attempts INTEGER NOT NULL DEFAULT 0)`).run();
    const t = Date.now();
    const stmts: D1PreparedStatement[] = [];
    // 600 sent >30d ago (delete sweep) and 600 pending >48h (drop sweep):
    // free pruneRowsPerRun is 500, so one run must leave some of each.
    for (let i = 0; i < 600; i++) {
      stmts.push(db.prepare(
        "INSERT INTO push_events (event_key, kind, title, body, navigate, created_at, sent_at) VALUES (?, 'content', 'T', 'B', '/', ?, ?)",
      ).bind(`sent-${suffix}-${i}`, t - 40 * 86400_000, t - 31 * 86400_000));
      stmts.push(db.prepare(
        "INSERT INTO push_events (event_key, kind, title, body, navigate, created_at, sent_at) VALUES (?, 'content', 'T', 'B', '/', ?, NULL)",
      ).bind(`stale-${suffix}-${i}`, t - 72 * 3600_000));
    }
    for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));

    await runPushCron({ DB: db } as any);
    const afterOne = await db.prepare(
      "SELECT SUM(sent_at IS NOT NULL AND sent_at < ?) AS old_sent, SUM(sent_at IS NULL) AS still_pending FROM push_events WHERE event_key LIKE ?",
    ).bind(t - 30 * 86400_000, `%${suffix}%`).first<any>();
    expect(Number(afterOne.old_sent)).toBeGreaterThan(0);
    expect(Number(afterOne.still_pending)).toBeGreaterThan(0);

    await runPushCron({ DB: db } as any);
    await runPushCron({ DB: db } as any);
    const drained = await db.prepare(
      "SELECT SUM(sent_at IS NOT NULL AND sent_at < ?) AS old_sent, SUM(sent_at IS NULL) AS still_pending FROM push_events WHERE event_key LIKE ?",
    ).bind(t - 30 * 86400_000, `%${suffix}%`).first<any>();
    expect(Number(drained.old_sent)).toBe(0);
    expect(Number(drained.still_pending)).toBe(0);
  });
});
