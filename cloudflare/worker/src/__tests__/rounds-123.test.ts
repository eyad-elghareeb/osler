/**
 * Round 123: a question edit must land on the question it read.
 *
 * PATCH /v1/admin/question-banks/:id/questions/:questionId reads the
 * stored question only to answer 404, then rewrites every editable
 * column with a bare UPDATE ... WHERE id = ?. An edit landing between
 * that read and the write is overwritten by the stale editor's copy,
 * answering ok:
 *
 * - an admin correcting the answer key (correct [1] -> [2]) racing a
 *   stale editor fixing a stem typo gets the wrong key back, with the
 *   old explanation, still published;
 * - an admin withdrawing a question (status -> draft) racing the same
 *   stale save gets it republished;
 * - a delete racing the save writes zero rows and still answers 200
 *   with an audit row for an edit that landed nowhere.
 *
 * The UPDATE now guards on the snapshot it read — every column it
 * rewrites, plus updated_at/updated_by, IS-compared so NULLs compare
 * and a race inside the same millisecond is still caught by the
 * fields. Zero rows changed re-reads to tell gone (the 404 it always
 * was) from changed (409 question_changed, nothing written, no
 * audit). Columns the edit never rewrites — the source's own numbers
 * — are not guarded, so refreshing them still lands beside an edit.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleQuestionBankRoutes, ensureQuestionBankSchema } from "../question-banks";

const suffix = crypto.randomUUID().slice(0, 8);
const adminId = `r123-admin-${suffix}`;
let clock = Date.now();
let audits: string[] = [];
let bank: any = null;
let question: any = null;

async function route(method: string, path: string, body?: unknown, db: unknown = env.DB) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await handleQuestionBankRoutes({
    request,
    env: { ...env, DB: db },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: `r123-${suffix}` },
    isAdmin: true,
    userId: adminId,
    json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
    readJson: (req: Request) => req.json(),
    auditLog: async (_env: unknown, _user: string, action: string) => {
      audits.push(action);
    },
    now: () => clock,
    newId: () => `qb-${crypto.randomUUID()}`,
    cohort: "default",
    cohortDefault: "default",
  } as any);
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

/** Real D1, except the first UPDATE of the bank's question table lets
 *  the racing edit land first — the exact interleaving the guard must
 *  survive. The racing writes keep updated_at/updated_by untouched, so
 *  only a guard that reads the fields themselves can catch them. */
function racedDb(race: () => Promise<void>) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (!raced && new RegExp(`^UPDATE ${bank.tableName} SET `, "i").test(sql.trim())) {
        raced = true;
        await race();
      }
      return stmt.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(env.DB.prepare(sql), sql),
    batch: (stmts: unknown[]) => (env.DB as any).batch(stmts),
  } as any;
}

const questionRow = () =>
  env.DB.prepare(
    `SELECT stem, correct, explanation, status, source_pass_rate, ppl_taken FROM ${bank.tableName} WHERE id = ?`,
  )
    .bind(question.id)
    .first<any>();

const staleSave = {
  stem: "Which enzyme is inhibited (typo fixed)?",
  options: ["A", "B", "C"],
  correct: [1],
  explanation: "Old explanation.",
  tags: ["cardio"],
  chapter: "Heart",
  status: "published",
};

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  clock += 1_000;
  audits = [];
  const slug = `r123-${suffix}-${Math.floor(clock % 100000)}`;
  const created = await route("POST", "/v1/admin/question-banks", {
    slug,
    name: "Round 123",
    tableName: `bank_${slug.replace(/-/g, "_")}`,
  });
  expect(created.status).toBe(201);
  bank = created.json.bank;
  const ok = await route("POST", `/v1/admin/question-banks/${bank.id}/questions`, {
    stem: "Which enzyme is inhibited?",
    options: ["A", "B", "C"],
    correct: [1],
    explanation: "Old explanation.",
    tags: ["cardio"],
    chapter: "Heart",
    status: "published",
  });
  expect(ok.status).toBe(201);
  question = ok.json.question;
  audits = [];
});

afterEach(async () => {
  if (bank?.tableName) await env.DB.prepare(`DROP TABLE IF EXISTS ${bank.tableName}`).run();
  if (bank?.id) await env.DB.prepare("DELETE FROM question_banks WHERE id = ?").bind(bank.id).run();
  bank = null;
  question = null;
});

describe("question PATCH must land on the question it read", () => {
  it("a stale save racing an answer-key correction does not restore the wrong key", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare(`UPDATE ${bank.tableName} SET correct = '[2]', explanation = 'Corrected explanation.' WHERE id = ?`)
        .bind(question.id)
        .run();
    });
    const res = await route("PATCH", `/v1/admin/question-banks/${bank.id}/questions/${question.id}`, staleSave, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("question_changed");
    const row = await questionRow();
    expect(row.correct).toBe("[2]");
    expect(row.explanation).toBe("Corrected explanation.");
    expect(row.stem).toBe("Which enzyme is inhibited?");
    expect(audits).toEqual([]);
  });

  it("a stale save racing a withdrawal does not republish the question", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare(`UPDATE ${bank.tableName} SET status = 'draft' WHERE id = ?`).bind(question.id).run();
    });
    const res = await route("PATCH", `/v1/admin/question-banks/${bank.id}/questions/${question.id}`, staleSave, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("question_changed");
    const row = await questionRow();
    expect(row.status).toBe("draft");
    expect(row.stem).toBe("Which enzyme is inhibited?");
    expect(audits).toEqual([]);
  });

  it("a save racing a delete answers the 404, not 200 with an audit row", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare(`DELETE FROM ${bank.tableName} WHERE id = ?`).bind(question.id).run();
    });
    const res = await route("PATCH", `/v1/admin/question-banks/${bank.id}/questions/${question.id}`, staleSave, db);
    expect(res.status).toBe(404);
    expect(await questionRow()).toBeNull();
    expect(audits).toEqual([]);
  });

  it("a source-numbers refresh beside the edit still lands, and is kept", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare(`UPDATE ${bank.tableName} SET source_pass_rate = 61, ppl_taken = 900 WHERE id = ?`)
        .bind(question.id)
        .run();
    });
    const res = await route("PATCH", `/v1/admin/question-banks/${bank.id}/questions/${question.id}`, staleSave, db);
    expect(res.status).toBe(200);
    const row = await questionRow();
    expect(row.stem).toContain("typo fixed");
    expect(row.source_pass_rate).toBe(61);
    expect(row.ppl_taken).toBe(900);
    expect(audits).toEqual(["question_bank_question_update"]);
  });

  it("an unraced edit lands and answers the question", async () => {
    const res = await route("PATCH", `/v1/admin/question-banks/${bank.id}/questions/${question.id}`, {
      ...staleSave,
      correct: [2],
      status: "draft",
    });
    expect(res.status).toBe(200);
    expect(res.json.question.correct).toEqual([2]);
    const row = await questionRow();
    expect(row.correct).toBe("[2]");
    expect(row.status).toBe("draft");
    expect(audits).toEqual(["question_bank_question_update"]);
  });
});
