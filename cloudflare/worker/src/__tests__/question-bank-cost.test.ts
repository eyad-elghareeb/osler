import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ensureQuestionBankAttemptSchema,
  ensureQuestionBankSchema,
  handleQuestionBankRoutes,
  handleQuestionBankStudentRoutes,
} from "../question-banks";

/* What the bank path costs the database.
 *
 * D1 bills and throttles by statements and rows, and the open question about
 * this feature was "what does a 1,281-question bank cost a student". This does
 * not answer the billing number - that counts rows *scanned*, which only the
 * real instance reports - but it pins the shape: the statements and the rows
 * that come back must not grow with the size of the bank. A regression that
 * loads a whole bank to show one page fails here instead of on his instance.
 */

const suffix = crypto.randomUUID();
const studentId = `cost-student-${suffix}`;
let clock = Date.now();

interface Counted {
  statements: number;
  rows: number;
  sqls?: string[];
}

/** Count statements issued and rows returned at the D1 client boundary. */
function counting(db: D1Database, stats: Counted) {
  const wrap = (stmt: any): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
    first: async (...args: unknown[]) => {
      const row = await stmt.first(...args);
      if (row) stats.rows += 1;
      return row;
    },
    all: async () => {
      const res = await stmt.all();
      stats.rows += res?.results?.length ?? 0;
      return res;
    },
    run: async () => stmt.run(),
    raw: async () => stmt.raw(),
  });
  return {
    prepare(sql: string) {
      stats.statements += 1;
      stats.sqls?.push(sql);
      return wrap(db.prepare(sql));
    },
    batch: (stmts: any[]) => db.batch(stmts.map((s) => s.__stmt ?? s)),
    exec: (sql: string) => db.exec(sql),
  } as unknown as D1Database;
}

function ctxWith(db: D1Database, handlerPath: string, method: string, body?: unknown, isAdmin = false) {
  const request = new Request(`https://worker.test${handlerPath}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const proxiedEnv = new Proxy(env, {
    get(target, prop) {
      if (prop === "DB") return db;
      return (target as any)[prop];
    },
  });
  return {
    request,
    env: proxiedEnv as any,
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin,
    userId: studentId,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async () => null,
    auditLog: async () => {},
    now: () => clock,
    cohort: "default",
    cohortDefault: "default",
    newId: () => `qb-${crypto.randomUUID()}`,
  } as any;
}

async function call(
  db: D1Database,
  handler: typeof handleQuestionBankRoutes,
  method: string,
  path: string,
  body?: unknown,
  isAdmin = false,
) {
  return handler(ctxWith(db, path, method, body, isAdmin));
}

async function makeBank(label: string, questions: number) {
  const slug = `${label}-${crypto.randomUUID().slice(0, 8)}`;
  const created = await call(
    env.DB,
    handleQuestionBankRoutes,
    "POST",
    "/v1/admin/question-banks",
    { slug, name: slug, tableName: `bank_${slug.replace(/-/g, "_")}` },
    true,
  );
  const { bank } = await created!.json<any>();
  await call(env.DB, handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "open" }, true);
  if (questions > 0) {
    // One statement per 50 rows: a single 600-row INSERT is SQLITE_TOOBIG in
    // the test runtime, and this is seeding, not the thing being measured.
    for (let start = 0; start < questions; start += 50) {
      const end = Math.min(start + 50, questions);
      const values = Array.from({ length: end - start }, (_, k) => {
        const i = start + k;
        return `('${bank.id}-q${i}', 'Question ${i} stem about the heart?', '["A","B","C","D"]', '[1]', 'Because.', NULL, NULL, NULL, 'published', ${i}, ${i})`;
      }).join(",");
      await env.DB.exec(
        `INSERT INTO ${bank.tableName} (id, stem, options, correct, explanation, ppl_taken, corr_taken, source_pass_rate, status, created_at, updated_at) VALUES ${values}`,
      );
    }
  }
  return bank;
}

let small: any;
let large: any;
const SMALL = 40;
const LARGE = 600;

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  await ensureQuestionBankAttemptSchema(env.DB);
  clock += 1_000;
  small = await makeBank("small", SMALL);
  large = await makeBank("large", LARGE);
});

describe("what a student's page costs the bank database", () => {
  it("reads a page, not the bank: the same cost at 40 questions and at 600", async () => {
    const measure = async (bank: any) => {
      const stats: Counted = { statements: 0, rows: 0 };
      const db = counting(env.DB, stats);
      const res = await call(
        db,
        handleQuestionBankStudentRoutes as any,
        "GET",
        `/v1/question-banks/${bank.id}/questions?page=1&limit=20`,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json<any>();
      expect(body.total).toBe(bank === small ? SMALL : LARGE);
      expect(body.questions).toHaveLength(20);
      return stats;
    };

    const atForty = await measure(small);
    const atSixHundred = await measure(large);

    // The point of the test: size must not change either number.
    expect(atSixHundred.statements).toBe(atForty.statements);
    expect(atSixHundred.rows).toBe(atForty.rows);
    // And the page must not carry the bank with it: 20 questions, 1 count, 1
    // registry read.
    expect(atSixHundred.rows).toBeLessThanOrEqual(22);
    expect(atSixHundred.statements).toBeLessThanOrEqual(4);

    console.log(`[cost] student page: ${atSixHundred.statements} statements, ${atSixHundred.rows} rows at ${LARGE} questions (same at ${SMALL})`);
  });

  it("lists banks with one count per bank, whatever the bank holds", async () => {
    const stats: Counted = { statements: 0, rows: 0 };
    const db = counting(env.DB, stats);
    const res = await call(db, handleQuestionBankStudentRoutes as any, "GET", "/v1/question-banks");
    expect(res!.status).toBe(200);
    const { banks } = await res!.json<any>();
    const shown = banks.find((b: any) => b.id === large.id);
    expect(shown.questions).toBe(LARGE);
    expect(shown.available).toBe(true);
    // One row per bank for the registry read, one row per bank for its COUNT:
    // the count is the database's, not a fetch of every question. Two banks
    // holding 40 and 600 questions cost the same as two holding none.
    expect(stats.rows).toBeLessThanOrEqual(banks.length * 2);
    expect(stats.statements).toBeLessThanOrEqual(2 + banks.length);
    console.log(`[cost] bank list: ${stats.statements} statements, ${stats.rows} rows for ${banks.length} banks`);
  });

  it("answers a question without reading the bank", async () => {
    const stats: Counted = { statements: 0, rows: 0 };
    const db = counting(env.DB, stats);
    const res = await call(db, handleQuestionBankStudentRoutes as any, "POST", `/v1/question-banks/${large.id}/answer`, {
      questionId: `${large.id}-q7`,
      chosen: [1],
    });
    expect(res!.status).toBe(200);
    const body = await res!.json<any>();
    expect(body.correct).toBe(true);
    expect(stats.rows).toBeLessThanOrEqual(6);
    expect(stats.statements).toBeLessThanOrEqual(6);
    console.log(`[cost] answer: ${stats.statements} statements, ${stats.rows} rows`);
  });
  it("answers from the counter row, not a COUNT over the student's history", async () => {
    // Seed history the counter already knows about, then answer once more:
    // the rate must include the history without scanning it.
    await env.DB.prepare(
      "INSERT INTO question_bank_attempt_stats (user_id, bank_id, answered, correct_count) VALUES (?, ?, 2000, 1500) ON CONFLICT(user_id, bank_id) DO UPDATE SET answered = 2000, correct_count = 1500",
    ).bind(studentId, large.id).run();
    const stats: Counted = { statements: 0, rows: 0, sqls: [] };
    const db = counting(env.DB, stats);
    const res = await call(db, handleQuestionBankStudentRoutes as any, "POST", `/v1/question-banks/${large.id}/answer`, {
      questionId: `${large.id}-q7`,
      chosen: [1],
    });
    expect(res!.status).toBe(200);
    const body = await res!.json<any>();
    expect(body.bankStats).toEqual({ answered: 2001, correct: 1501 });
    expect(stats.sqls!.some((sql) => sql.includes("COUNT(*)") && sql.includes("question_bank_attempts"))).toBe(false);
  });

  it("admin bank list counts are cached for a minute like the student list", async () => {
    const first: Counted = { statements: 0, rows: 0, sqls: [] };
    const res1 = await call(counting(env.DB, first), handleQuestionBankRoutes, "GET", "/v1/admin/question-banks", undefined, true);
    expect(res1!.status).toBe(200);
    const banks1 = (await res1!.json<any>()).banks;
    expect(banks1.find((b: any) => b.id === large.id).questionCount).toBe(LARGE);

    const second: Counted = { statements: 0, rows: 0, sqls: [] };
    const res2 = await call(counting(env.DB, second), handleQuestionBankRoutes, "GET", "/v1/admin/question-banks", undefined, true);
    expect(res2!.status).toBe(200);
    const banks2 = (await res2!.json<any>()).banks;
    expect(banks2.find((b: any) => b.id === large.id).questionCount).toBe(LARGE);
    // Repeat open inside the window: no per-bank COUNT scan at all.
    expect(second.sqls!.filter((sql) => sql.includes("COUNT(*)"))).toHaveLength(0);
    expect(second.statements).toBeLessThan(first.statements);
  });

  it("admin questions page reads its page plus one count, no window scan", async () => {
    const stats: Counted = { statements: 0, rows: 0, sqls: [] };
    const res = await call(
      counting(env.DB, stats),
      handleQuestionBankRoutes,
      "GET",
      `/v1/admin/question-banks/${large.id}/questions?page=1&limit=25&q=heart`,
      undefined,
      true,
    );
    expect(res!.status).toBe(200);
    const body = await res!.json<any>();
    expect(body.total).toBe(LARGE);
    expect(body.questions).toHaveLength(25);
    expect(body.questions[0].total_n).toBeUndefined();
    // Page + COUNT in one batch. The window count this replaced returned
    // the same rows but scanned every match several times over
    // (20,001 rows_read for a 20-row page of a 5,000-question bank).
    const tableSqls = stats.sqls!.filter((sql) => sql.includes(large.tableName));
    expect(tableSqls).toHaveLength(2);
    expect(tableSqls.some((sql) => sql.includes("OVER ()"))).toBe(false);
  });
});
