import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleQuestionBankRoutes, ensureQuestionBankSchema, availableD1Bindings, questionTableStatements } from "../question-banks";

/* The registry is the only thing that says where a bank's questions live, so
 * these cases pin the two rules that keep it safe: a binding a row names must
 * exist on this Worker (never a fallback to the core database), and a table
 * name reaches SQL, so it is validated rather than trusted. */

const suffix = crypto.randomUUID();
const adminId = `bank-admin-${suffix}`;
let clock = Date.now();

async function route(method: string, path: string, body?: unknown, isAdmin = true) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return handleQuestionBankRoutes({
    request,
    env,
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin,
    userId: adminId,
    json: (payload, status = 200) => Response.json(payload, { status }),
    readJson: (req) => req.json(),
    auditLog: async () => {},
    now: () => clock,
    newId: () => `qb-${crypto.randomUUID()}`,
    // The registry is cohort-scoped; these cases run as the default cohort,
    // which is the instance a single-cohort deployment is.
    cohort: "default",
    cohortDefault: "default",
  });
}

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  clock += 1_000;
});

afterEach(async () => {
  await env.DB.prepare("DELETE FROM question_banks WHERE created_by = ?").bind(adminId).run();
});

describe("question-bank registry", () => {
  it("creates a draft bank on the core binding and lists it", async () => {
    const created = await route("POST", "/v1/admin/question-banks", {
      slug: `cardio-${suffix.slice(0, 8)}`,
      name: "Cardiology",
      tableName: "bank_cardiology",
    });
    expect(created?.status).toBe(201);
    const { bank } = await created!.json<any>();
    expect(bank.status).toBe("draft");
    expect(bank.dbBinding).toBe("DB");
    expect(bank.tableName).toBe("bank_cardiology");

    const list = await route("GET", "/v1/admin/question-banks");
    expect(list?.status).toBe(200);
    const { banks, availableBindings } = await list!.json<any>();
    expect(banks.some((b: any) => b.id === bank.id)).toBe(true);
    expect(availableBindings).toContain("DB");
  });

  it("refuses a binding this Worker does not have, and says which ones exist", async () => {
    const res = await route("POST", "/v1/admin/question-banks", {
      slug: `neuro-${suffix.slice(0, 8)}`,
      name: "Neurology",
      dbBinding: "DB_NOT_DEPLOYED",
      tableName: "bank_neurology",
    });
    expect(res?.status).toBe(400);
    const payload = await res!.json<any>();
    expect(payload.code).toBe("unknown_binding");
    expect(payload.availableBindings).toContain("DB");
    expect(payload.error).toContain("DB_NOT_DEPLOYED");
    // Nothing was written: a refused row must not exist under a fallback.
    const rows = await env.DB.prepare("SELECT id FROM question_banks WHERE slug = ?")
      .bind(`neuro-${suffix.slice(0, 8)}`)
      .all();
    expect(rows.results).toHaveLength(0);
  });

  it("refuses a table name that could not be a safe identifier", async () => {
    for (const tableName of ["questions", "bank_", "bank_Cardio", "bank_cardio; DROP TABLE x", "bank_ok--"]) {
      const res = await route("POST", "/v1/admin/question-banks", {
        slug: `t${Math.abs(tableName.length)}-${suffix.slice(0, 6)}`,
        name: "Bank",
        tableName,
      });
      expect(res?.status, tableName).toBe(400);
      expect((await res!.json<any>()).code).toBe("invalid_table");
    }
  });

  it("refuses a duplicate slug", async () => {
    const slug = `dupe-${suffix.slice(0, 8)}`;
    const first = await route("POST", "/v1/admin/question-banks", { slug, name: "One", tableName: "bank_one" });
    expect(first?.status).toBe(201);
    const second = await route("POST", "/v1/admin/question-banks", { slug, name: "Two", tableName: "bank_two" });
    expect(second?.status).toBe(409);
    expect((await second!.json<any>()).code).toBe("slug_taken");
  });

  it("only opens a bank on request, and only to a valid status", async () => {
    const created = await route("POST", "/v1/admin/question-banks", {
      slug: `open-${suffix.slice(0, 8)}`,
      name: "Opening",
      tableName: "bank_opening",
    });
    const { bank } = await created!.json<any>();
    const opened = await route("PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "open" });
    expect(opened?.status).toBe(200);
    expect((await opened!.json<any>()).bank.status).toBe("open");
    const bad = await route("PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "published" });
    expect(bad?.status).toBe(400);
    expect((await bad!.json<any>()).code).toBe("invalid_status");
  });

  it("creates the bank's own question table with the registry row", async () => {
    const slug = `tbl-${suffix.slice(0, 8)}`;
    const created = await route("POST", "/v1/admin/question-banks", { slug, name: "Tabled", tableName: `bank_${slug.replace(/-/g, "_")}` });
    expect(created?.status).toBe(201);
    const { bank } = await created!.json<any>();
    expect(bank.questionCount).toBe(0);
    // The table exists and takes a question: a registry row is never a row
    // pointing at nothing.
    await env.DB.prepare(
      `INSERT INTO ${bank.tableName} (id, stem, options, correct, created_at, updated_at) VALUES ('q1', 'Stem', '["A","B"]', '[1]', 1, 1)`,
    ).run();
    const listed = await route("GET", "/v1/admin/question-banks");
    const { banks } = await listed!.json<any>();
    expect(banks.find((b: any) => b.id === bank.id).questionCount).toBe(1);
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("reports 0 for a bank whose table is missing, without failing the list", async () => {
    const slug = `gone-${suffix.slice(0, 8)}`;
    const created = await route("POST", "/v1/admin/question-banks", { slug, name: "Gone", tableName: `bank_${slug.replace(/-/g, "_")}` });
    const { bank } = await created!.json<any>();
    // Someone dropped the table by hand, or a restore lost it.
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
    const listed = await route("GET", "/v1/admin/question-banks");
    expect(listed?.status).toBe(200);
    const { banks } = await listed!.json<any>();
    expect(banks.find((b: any) => b.id === bank.id).questionCount).toBe(0);
  });

  it("keeps the source's identity and its numbers apart from ours", async () => {
    const slug = `src-${suffix.slice(0, 8)}`;
    const created = await route("POST", "/v1/admin/question-banks", { slug, name: "Sourced", tableName: `bank_${slug.replace(/-/g, "_")}` });
    const { bank } = await created!.json<any>();
    // A question imported from a bank elsewhere: our id, their id, their
    // numbers, and the provenance of those numbers.
    await env.DB.prepare(
      `INSERT INTO ${bank.tableName}
        (id, source_id, source_bank, source_platform, source_imported_at, parent_q_id, question_type, item_index,
         stem, options, correct, ppl_taken, corr_taken, source_pass_rate, source_difficulty, choice_stats, created_at, updated_at)
       VALUES ('ours-1', '4471', 'UWorld Step 1', 'uworld', 1700000000000, '4470', 2, 3,
         'Stem', '["A","B"]', '[1]', 1200, 780, 65, 2.4, NULL, 1, 1)`,
    ).run();
    const row = await env.DB.prepare(
      `SELECT source_id, source_bank, source_platform, source_imported_at, parent_q_id, question_type, item_index,
              ppl_taken, corr_taken, source_pass_rate, source_difficulty, choice_stats
       FROM ${bank.tableName} WHERE id = 'ours-1'`,
    ).first<any>();
    expect(row.source_id).toBe("4471");
    expect(row.source_bank).toBe("UWorld Step 1");
    expect(row.source_platform).toBe("uworld");
    expect(row.source_imported_at).toBe(1700000000000);
    expect(row.parent_q_id).toBe("4470");
    expect(row.question_type).toBe(2);
    expect(row.item_index).toBe(3);
    expect(row.ppl_taken).toBe(1200);
    expect(row.corr_taken).toBe(780);
    // The source's own pass rate and difficulty, stored as given: the display
    // reads these, it never recomputes a percentage from our attempts.
    expect(row.source_pass_rate).toBe(65);
    expect(row.source_difficulty).toBe(2.4);
    // Absent source uptake stays absent - never 0, which would read as "0%".
    expect(row.choice_stats).toBeNull();
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("refuses to build SQL for a table name that did not pass validation", () => {
    expect(() => questionTableStatements("questions")).toThrow(/invalid table name/i);
    expect(() => questionTableStatements("bank_ok; DROP TABLE x")).toThrow(/invalid table name/i);
    // Table plus the one status index every query uses; the former source
    // and parent indexes answered no query and billed every import.
    expect(questionTableStatements("bank_ok")).toHaveLength(2);
  });

  it("stores a question through the same rules the backfill uses", async () => {
    const slug = `ed-${suffix.slice(0, 8)}`;
    const created = await route("POST", "/v1/admin/question-banks", { slug, name: "Editable", tableName: `bank_${slug.replace(/-/g, "_")}` });
    const { bank } = await created!.json<any>();

    // A row the backfill would reject cannot be stored here either.
    const rejected = await route("POST", `/v1/admin/question-banks/${bank.id}/questions`, { stem: "Stem", options: ["A", "B"], correct: [5] });
    expect(rejected?.status).toBe(400);
    expect((await rejected!.json<any>()).code).toBe("answer_out_of_range");

    const ok = await route("POST", `/v1/admin/question-banks/${bank.id}/questions`, {
      stem: "Which enzyme is inhibited?",
      options: ["A", "B", "C"],
      correct: [1],
      explanation: "Because.",
      tags: ["cardio"],
      status: "published",
    });
    expect(ok?.status).toBe(201);
    const { question } = await ok!.json<any>();

    const list = await route("GET", `/v1/admin/question-banks/${bank.id}/questions?q=enzyme`);
    expect(list?.status).toBe(200);
    const listed = await list!.json<any>();
    expect(listed.total).toBe(1);
    expect(listed.questions[0].correct).toEqual([1]);
    expect(listed.questions[0].status).toBe("published");

    // An edit keeps the row's identity and its source numbers untouched.
    await env.DB.prepare(`UPDATE ${bank.tableName} SET source_pass_rate = 61, ppl_taken = 900 WHERE id = ?`).bind(question.id).run();
    const patched = await route("PATCH", `/v1/admin/question-banks/${bank.id}/questions/${question.id}`, {
      stem: "Which enzyme is inhibited (edited)?",
      options: ["A", "B", "C"],
      correct: [2],
      status: "draft",
    });
    expect(patched?.status).toBe(200);
    const after = await env.DB.prepare(`SELECT stem, correct, status, source_pass_rate, ppl_taken FROM ${bank.tableName} WHERE id = ?`).bind(question.id).first<any>();
    expect(after.stem).toContain("edited");
    expect(after.correct).toBe("[2]");
    expect(after.status).toBe("draft");
    expect(after.source_pass_rate).toBe(61);
    expect(after.ppl_taken).toBe(900);
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("is admin only", async () => {
    const res = await route("GET", "/v1/admin/question-banks", undefined, false);
    expect(res?.status).toBe(403);
  });

  it("reads the bindings from the environment, not a list in code", () => {
    const bindings = availableD1Bindings(env);
    expect(bindings).toContain("DB");
    expect(bindings).not.toContain("DB_NOT_DEPLOYED");
  });
});
