/**
 * Round 99 (list windows): page/limit must refuse, not clamp.
 *
 * The analytics panels, the question-bank question lists (admin and
 * student) and the qbank-analysis flags list were the last list doors
 * still reading a present-but-unusable window through clampInt:
 * limit=garbage answered the default 20/25/50, limit=9999 answered
 * the cap, page=0/-3/1.9 answered page 1/1/1 — all ok, all a
 * different window than the one asked for, and for the analytics
 * content panel the clamped limit still paid the full-pool scan.
 * Range/window/live on those same panels already refuse; the search
 * door's limit/offset already refuse via parseIntParam. Absent keeps
 * each door's default, a canonical in-range integer is honoured, and
 * every other present spelling is a 400 before any cache or scan.
 */
import { describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleAnalytics } from "../analytics";
import {
  ensureQuestionBankSchema,
  handleQuestionBankRoutes,
  handleQuestionBankStudentRoutes,
} from "../question-banks";
import { handleQbankAnalysisRoutes } from "../qbank-analysis";

const origin = "https://worker.test";
const log = { requestId: "r99", info() {}, warn() {}, error() {} } as any;
const suffix = crypto.randomUUID().slice(0, 8);

async function analytics(path: string) {
  const url = new URL(`${origin}${path}`);
  // An empty env proves the refusal lands before any cache, shard
  // bootstrap or scan: a door that got past validation would throw
  // on the missing bindings instead of answering.
  const res = await handleAnalytics(
    new Request(url.toString()), {} as any, url, origin, log,
    { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

function bankCtx(request: Request) {
  return {
    request, env: testEnv, url: new URL(request.url), origin, log,
    isAdmin: true, userId: `r99-admin-${suffix}`,
    json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
    readJson: (req: Request) => req.json(), auditLog: async () => {},
    now: () => Date.now(), newId: () => `qb-${crypto.randomUUID()}`,
    cohort: "default", cohortDefault: "default",
  } as any;
}

async function bankRoute(method: string, path: string, body?: unknown) {
  const request = new Request(`${origin}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await handleQuestionBankRoutes(bankCtx(request));
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

async function studentBankRoute(path: string) {
  const res = await handleQuestionBankStudentRoutes(bankCtx(new Request(`${origin}${path}`)));
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

describe("analytics list limits refuse, never clamp", () => {
  it("refuses a present-but-unusable limit on every limited panel before any scan", async () => {
    for (const path of [
      "/v1/admin/analytics/top-pages",
      "/v1/admin/analytics/errors",
      "/v1/admin/analytics/api-performance",
      "/v1/admin/analytics/content",
    ]) {
      for (const bad of ["", "garbage", "0", "-5", "2.5", "101", "1e3", " 20"]) {
        const res = await analytics(`${path}?limit=${encodeURIComponent(bad)}`);
        expect(res.status, `${path}?limit=${JSON.stringify(bad)}`).toBe(400);
        expect(res.json.error).toContain("limit must be an integer from 1 to 100");
      }
    }
    for (const bad of ["garbage", "0", "501"]) {
      const res = await analytics(`/v1/admin/analytics/question-quality?pack=pack-a&limit=${bad}`);
      expect(res.status, `question-quality limit=${bad}`).toBe(400);
      expect(res.json.error).toContain("limit must be an integer from 1 to 500");
    }
  });
});

describe("question-bank list windows refuse, never clamp", () => {
  it("admin and student lists 400 a bad page/limit and honour canonical ones", async () => {
    await ensureQuestionBankSchema(testEnv.DB);
    const tableName = `bank_r99_${suffix}`;
    const created = await bankRoute("POST", "/v1/admin/question-banks", {
      slug: `r99-${suffix}`, name: "R99", tableName,
    });
    expect(created.status).toBe(201);
    const bankId = created.json.bank?.id ?? created.json.id;
    for (let i = 0; i < 5; i++) {
      await testEnv.DB.prepare(
        `INSERT INTO ${tableName} (id, stem, options, correct, status, created_at, updated_at) VALUES (?, ?, '[]', '[]', 'published', ?, ?)`,
      ).bind(`q-${suffix}-${i}`, `stem ${i}`, Date.now() + i, Date.now() + i).run();
    }
    await testEnv.DB.prepare("UPDATE question_banks SET status = 'open' WHERE id = ?").bind(bankId).run();

    for (const qs of ["page=garbage", "page=0", "page=-1", "page=1.9", "page=100001", "limit=", "limit=0", "limit=2.9", "limit=101", "limit=1e999"]) {
      const res = await bankRoute("GET", `/v1/admin/question-banks/${bankId}/questions?${qs}`);
      expect(res.status, `admin ${qs}`).toBe(400);
    }
    for (const qs of ["page=garbage", "page=0", "limit=51", "limit=2.9"]) {
      const res = await studentBankRoute(`/v1/question-banks/${bankId}/questions?${qs}`);
      expect(res.status, `student ${qs}`).toBe(400);
    }

    const admin = await bankRoute("GET", `/v1/admin/question-banks/${bankId}/questions?page=2&limit=2`);
    expect(admin.status).toBe(200);
    expect(admin.json).toMatchObject({ total: 5, page: 2, limit: 2 });
    expect(admin.json.questions).toHaveLength(2);

    const student = await studentBankRoute(`/v1/question-banks/${bankId}/questions?page=1&limit=50`);
    expect(student.status).toBe(200);
    expect(student.json.total).toBe(5);
    expect(student.json.questions).toHaveLength(5);

    const absent = await bankRoute("GET", `/v1/admin/question-banks/${bankId}/questions`);
    expect(absent.status).toBe(200);
    expect(absent.json).toMatchObject({ page: 1, limit: 25 });
  });
});

describe("qbank-analysis flags limit refuses, never clamps", () => {
  it("400s a bad limit and honours a canonical one", async () => {
    const bankId = `bank-r99-${suffix}`;
    const runId = `run-r99-${suffix}`;
    await testEnv.DB.prepare("CREATE TABLE IF NOT EXISTS qbank_analysis_runs (id TEXT PRIMARY KEY, bank_id TEXT)").run();
    await testEnv.DB.prepare(
      "CREATE TABLE IF NOT EXISTS qbank_analysis_flags (run_id TEXT NOT NULL, question_id TEXT NOT NULL, code TEXT NOT NULL, probability REAL, margin REAL, reason TEXT NOT NULL, payload TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT, PRIMARY KEY (run_id, question_id, code))",
    ).run();
    await testEnv.DB.prepare(
      "INSERT INTO question_banks (id, slug, name, table_name, created_at, updated_at, cohort_id) VALUES (?, ?, 'R99 flags', ?, 1, 1, 'default')",
    ).bind(bankId, `r99-flags-${suffix}`, `bank_r99_flags_${suffix}`).run();
    await testEnv.DB.prepare("INSERT INTO qbank_analysis_runs (id, bank_id) VALUES (?, ?)").bind(runId, bankId).run();
    await testEnv.DB.prepare(
      "INSERT INTO qbank_analysis_flags (run_id, question_id, code, reason, status, created_at, updated_at) VALUES (?, 'q1', 'answer_key', 'r', 'open', 1, 1)",
    ).bind(runId).run();

    async function flags(qs: string) {
      const url = new URL(`${origin}/v1/admin/qbank-analysis/runs/${runId}/flags?${qs}`);
      const res = await handleQbankAnalysisRoutes({
        request: new Request(url.toString()),
        env: { DB: testEnv.DB },
        url, origin, log,
        isAdmin: true, userId: "admin-1",
        json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
        readJson: async () => ({}),
        now: () => Date.now(),
        newId: () => crypto.randomUUID(),
        auditLog: async () => {},
        decryptField: async () => null,
        cohort: "default", cohortDefault: "default",
      } as any);
      return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
    }

    for (const qs of ["limit=garbage", "limit=0", "limit=201", "limit=2.5"]) {
      const res = await flags(qs);
      expect(res.status, qs).toBe(400);
      expect(res.json.error).toContain("limit must be an integer from 1 to 200");
    }
    const ok = await flags("limit=200");
    expect(ok.status).toBe(200);
    expect(ok.json.flags).toHaveLength(1);
  });
});
