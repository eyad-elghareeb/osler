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
}

/** Count statements issued and rows returned at the D1 client boundary. */
function counting(db: D1Database, stats: Counted) {
  const wrap = (stmt: any): any => ({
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
      return wrap(db.prepare(sql));
    },
    batch: (stmts: any[]) => db.batch(stmts),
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
});
