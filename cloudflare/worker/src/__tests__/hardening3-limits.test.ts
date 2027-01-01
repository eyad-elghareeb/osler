/**
 * Round-3 hardening proofs. Each test names a door that spent CPU, D1
 * writes or served stored bytes without the bound its sibling routes carry:
 *
 *  - Exam pack assets served the stored content type verbatim with no CSP
 *    and no nosniff, so an SVG/HTML object under images/ rendered (and ran
 *    script) in the worker origin — the exact stored-XSS shape
 *    content-serve.ts exists to close on /v1/content/* and the admin asset
 *    route, missed on this third door onto the same bytes.
 *  - The exam submit, the grading-import CSV, the admin draft save, the
 *    Gemini live-token mint and the MCP OAuth register/token bodies read
 *    the request with request.text()/request.json() — no size bound at
 *    all, while every other route reads through the capped helpers in
 *    http.ts. OAuth registration is pre-auth and writes a D1 row per call,
 *    with an unbounded redirect_uris list stored verbatim.
 *  - PUT /v1/me/cohort and /v1/me/semester write (and load the whole
 *    account scope) with no meter; GET /v1/auth/me, the session/token/key
 *    reads, POST /v1/auth/logout and the public /og card likewise.
 *  - POST /v1/pdf/text was metered per IP only: one account rotating IPs
 *    could run unbounded 20 MB / 400-page parses.
 *  - GET /v1/exams loaded EVERY attempt the student ever made, all
 *    columns including answer blobs, to decorate a 200-exam list.
 *  - Search and PDF failures returned the raw internal error message to
 *    the student.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleExamAssetRequest, handleExamRoutes, ensureExamSchema, mintExamAssetTicket } from "../exams";
import { handleRegister } from "../mcp/oauth";
import { RATE_LIMIT_MAX } from "../rate-buckets";
import { PLAN_FIXED_BUCKETS } from "../rate-limit";
import indexSource from "../index.ts?raw";
import adminSource from "../admin.ts?raw";
import examsSource from "../exams.ts?raw";
import oauthSource from "../mcp/oauth.ts?raw";

const SECRET = "hardening3-secret";

function assetEnv(contentType: string) {
  const stmt = (sql: string): any => ({
    bind: () => stmt(sql),
    first: async () => {
      if (sql.includes("FROM exams")) return { id: "exam-h3", content_id: "content-h3" };
      if (sql.includes("FROM content_objects")) {
        return { r2_key_base: "content/exam/content-h3", origin_r2_key: null, published_r2_key: null };
      }
      if (sql.includes("FROM exam_attempts")) return { ok: 1 };
      return null;
    },
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 0 } }),
  });
  const db = { prepare: stmt, batch: async (s: unknown[]) => s } as unknown as D1Database;
  return {
    DB: db,
    EXAMS_DB: db,
    JWT_SECRET: SECRET,
    CONTENT: {
      get: async () => ({
        body: "STORED-BYTES",
        httpMetadata: { contentType },
        // R2 writes the uploader's metadata back over whatever we set.
        writeHttpMetadata: (headers: Headers) => headers.set("content-type", contentType),
      }),
    },
  } as unknown as Parameters<typeof handleExamAssetRequest>[0];
}

async function asset(envForAsset: Parameters<typeof handleExamAssetRequest>[0], name: string) {
  const ticket = await mintExamAssetTicket(envForAsset, "exam-h3", "user-h3", Date.now() + 60_000, `attempt-${name}`);
  const url = new URL(`https://host/v1/exams/exam-h3/assets/images/${name}?t=${ticket}`);
  return handleExamAssetRequest(envForAsset, new Request(url), url, "https://site.example", () => true, () => "1.1.1.1");
}

// First in the file: ensureExamSchema memoises per isolate, and the
// asset tests below drive it with a fake DB — running them first would
// leave the real EXAMS_DB without its schema for this test.
describe("exam submit body bound", () => {
  it("refuses an oversized submit with 413 and leaves the attempt open", async () => {
    const suffix = crypto.randomUUID();
    const userId = `h3-owner-${suffix}`;
    const examId = `h3-exam-${suffix}`;
    const contentId = `h3-content-${suffix}`;
    const pack = JSON.stringify({ questions: [{ id: "q1", question: "Q", options: ["A", "B"], correct: 1 }] });
    await ensureExamSchema(env as any);
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
      id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`).run();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at) VALUES (?, ?, 'exam', 'H3', ?, ?, ?)",
    ).bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
    await env.EXAMS_DB.prepare(
      "INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id) VALUES (?, ?, 'H3', 30, 'active', ?, ?, ?, 'cohort-a')",
    ).bind(examId, contentId, userId, now, now).run();
    const route = (method: string, path: string, body?: string) => {
      const request = new Request(`https://worker.test${path}`, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body,
      });
      return handleExamRoutes({
        request,
        env: { ...env, JWT_SECRET: SECRET } as any,
        session: { user: { id: userId, role: "student", cohort_id: "cohort-a" }, sessionId: `s-${suffix}` },
        url: new URL(request.url),
        origin: "https://worker.test",
        log: { requestId: suffix },
        isAdmin: false,
        json: (payload: any, status = 200) => Response.json(payload, { status }),
        readJson: (req: Request) => req.json(),
        r2Get: async (_e: any, key: string) => (key === `content/exam/${contentId}/draft.json` ? pack : null),
        r2Put: async () => {},
        auditLog: async () => {},
        id: () => `attempt-${crypto.randomUUID()}`,
        now: () => Date.now(),
        rateLimitUser: () => true,
      } as any);
    };
    try {
      const started = await route("POST", `/v1/exams/${examId}/start`);
      expect(started?.status).toBe(201);
      const attemptId = (await started!.json<any>()).attempt.id;
      const huge = JSON.stringify({ answers: { q1: "x".repeat(1_100_000) } });
      const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, huge);
      expect(submitted?.status).toBe(413);
      const row = await env.EXAMS_DB.prepare("SELECT status FROM exam_attempts WHERE id = ?").bind(attemptId).first<any>();
      expect(row.status).toBe("in_progress");
    } finally {
      await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
      await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
      await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
    }
  });
});

describe("exam asset serve decision", () => {
  it("serves an SVG diagram under a no-script policy with nosniff", async () => {
    const res = await asset(assetEnv("image/svg+xml"), `diagram-${crypto.randomUUID()}.svg`);
    expect(res!.status).toBe(200);
    expect(res!.headers.get("content-type")).toContain("image/svg+xml");
    expect(res!.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res!.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("downloads an HTML object instead of rendering it in the worker origin", async () => {
    const res = await asset(assetEnv("text/html"), `page-${crypto.randomUUID()}.html`);
    expect(res!.status).toBe(200);
    expect(res!.headers.get("content-type")).toContain("application/octet-stream");
    expect(res!.headers.get("content-disposition")).toContain("attachment");
    expect(res!.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("downloads a PNG-named object whose stored type claims HTML", async () => {
    const res = await asset(assetEnv("text/html"), `photo-${crypto.randomUUID()}.png`);
    expect(res!.headers.get("content-type")).toContain("application/octet-stream");
    expect(res!.headers.get("content-disposition")).toContain("attachment");
  });
});

describe("MCP OAuth registration bounds", () => {
  function registerEnv() {
    const inserts: unknown[][] = [];
    const db = {
      prepare: () => ({
        bind: (...args: unknown[]) => ({
          run: async () => { inserts.push(args); return { meta: { changes: 1 } }; },
          first: async () => null,
        }),
      }),
    };
    const host = {
      requireWebSession: async () => null,
      rateLimit: () => true,
      sha256: async () => "hash",
      auditLog: async () => {},
      now: () => Date.now(),
    };
    return { env: { DB: db } as any, host: host as any, inserts };
  }
  const post = (body: string) =>
    new Request("https://host/v1/mcp/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

  it("refuses an unbounded redirect_uris list and stores nothing", async () => {
    const { env: e, host, inserts } = registerEnv();
    const uris = Array.from({ length: 500 }, (_, i) => `https://client-${i}.example/callback`);
    const res = await handleRegister(post(JSON.stringify({ redirect_uris: uris })), e, "https://site.example", "1.1.1.1", host);
    expect(res.status).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  it("refuses a single absurdly long redirect uri", async () => {
    const { env: e, host, inserts } = registerEnv();
    const uri = `https://client.example/${"a".repeat(100_000)}`;
    const res = await handleRegister(post(JSON.stringify({ redirect_uris: [uri] })), e, "https://site.example", "1.1.1.1", host);
    expect(res.status).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  it("still registers an ordinary client", async () => {
    const { env: e, host, inserts } = registerEnv();
    const res = await handleRegister(
      post(JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] })),
      e, "https://site.example", "1.1.1.1", host,
    );
    expect(res.status).toBe(201);
    expect(inserts).toHaveLength(1);
  });
});

describe("bounded body readers everywhere", () => {
  it("no route reads a request body without a size bound", () => {
    for (const [name, source] of [["index", indexSource], ["admin", adminSource], ["exams", examsSource], ["oauth", oauthSource]] as const) {
      expect(source, name).not.toMatch(/request\.json\(\)/);
      expect(source, name).not.toMatch(/request\.text\(\)/);
      expect(source, name).not.toMatch(/request\.clone\(\)\.json\(\)/);
    }
  });
});

describe("metering gaps", () => {
  it("pdf text has a per-user bucket at the same plan-fixed ceiling", () => {
    expect(RATE_LIMIT_MAX["pdf:text_user" as keyof typeof RATE_LIMIT_MAX]).toBe(RATE_LIMIT_MAX["pdf:text"]);
    expect(PLAN_FIXED_BUCKETS.has("pdf:text_user" as never)).toBe(true);
    expect(indexSource).toContain('"pdf:text_user"');
  });

  it("the me/cohort and me/semester writes spend the account-mutation budget", () => {
    const cohort = indexSource.slice(indexSource.indexOf('"/v1/me/cohort"'), indexSource.indexOf('"/v1/me/semester"'));
    const semesterStart = indexSource.indexOf('"/v1/me/semester"');
    const semester = indexSource.slice(semesterStart, indexSource.indexOf('"/v1/me/plan"', semesterStart));
    expect(cohort).toContain('"account:mutation"');
    expect(semester).toContain('"account:mutation"');
  });

  it("logout and the public og card are metered", () => {
    const logout = indexSource.slice(indexSource.indexOf('"/v1/auth/logout"'), indexSource.indexOf('"/v1/auth/refresh"'));
    expect(logout).toContain("rateLimit(");
    const og = indexSource.slice(indexSource.indexOf('"/og"'), indexSource.indexOf('"/v1/support/tickets"'));
    expect(og).toContain('"public:metadata"');
  });
});

describe("exam list cost", () => {
  it("does not load every attempt the student ever made, blobs included", () => {
    expect(examsSource).not.toContain("SELECT * FROM exam_attempts WHERE user_id = ? ORDER BY started_at ASC");
  });
});

describe("internal errors stay internal", () => {
  it("search and pdf failures do not return the raw error message", () => {
    expect(indexSource).not.toContain('code: "search_unavailable", detail');
    expect(indexSource).not.toContain("return json({ error: message }, 422");
  });
});
